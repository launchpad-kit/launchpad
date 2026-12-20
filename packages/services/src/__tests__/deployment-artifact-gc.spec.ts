import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTestDatabase } from "@launchpad-kit/database/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { artifactStorageKey, resolveArtifactPath } from "../artifacts";
import {
    collectArtifacts,
    deleteDeletedDeploymentArtifacts,
    runGarbageCollection,
    sweepOrphanArtifactFiles,
} from "../artifact-gc";
import { parseDeploymentConfig } from "../app-routing-config";
import { markDeploymentRecoveryBlocked } from "../deployment-recovery";

let source: Awaited<ReturnType<typeof createTestDatabase>>;
let dataDir: string;
let actor: string;
let org: string;
let app: string;
beforeEach(async () => {
    source = await createTestDatabase();
    await source.migrate();
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "lp-model-gc-"));
    actor = randomUUID();
    org = randomUUID();
    await source.db
        .insertInto("user")
        .values({
            id: actor,
            name: "Owner",
            email: "gc@example.invalid",
            emailVerified: false,
            role: "user",
        })
        .execute();
    await source.db
        .insertInto("organization")
        .values({
            id: org,
            name: "GC",
            slug: "gc",
            createdAt: new Date(),
        })
        .execute();
    const project = await source.db
        .insertInto("project")
        .values({
            organization_id: org,
            created_by: actor,
            slug: "site",
            name: "Site",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
    app = (
        await source.db
            .insertInto("app")
            .values({
                organization_id: org,
                project_id: project.id,
                slug: "site",
                created_by: actor,
            })
            .returning("id")
            .executeTakeFirstOrThrow()
    ).id;
});
afterEach(async () => {
    await source?.destroy();
    if (dataDir) await fs.rm(dataDir, { recursive: true, force: true });
});

async function artifact(label = "archive-fixture") {
    const content = Buffer.from(label);
    const digest = createHash("sha256").update(content).digest("hex");
    const storageKey = artifactStorageKey(org, digest);
    const file = resolveArtifactPath(dataDir, storageKey);
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.writeFile(file, content);
    const row = await source.db
        .insertInto("artifact")
        .values({
            organization_id: org,
            created_by: actor,
            digest,
            storage_key: storageKey,
            size_bytes: content.length,
            expanded_bytes: content.length,
            entry_count: 1,
            created_at: new Date(Date.now() - 86400000 * 3),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
    return { id: row.id, file };
}

async function pin(
    artifactId: string,
    state: "active" | "deleted",
    status: "succeeded" | "reconciliation-needed",
    recent: boolean,
) {
    const id = randomUUID();
    const appName = `lp-${id.replaceAll("-", "").slice(0, 10)}`;
    const hostname = `${appName}.apps.example.net`;
    await source.db.transaction().execute(async (trx) => {
        await trx
            .insertInto("deployment")
            .values({
                id,
                organization_id: org,
                app_id: app,
                artifact_id: artifactId,
                hostname,
                app_name: appName,
                requested_by: actor,
                status,
                desired_state: state,
                image_tag: `launchpad/site:${id}`,
                image_id: `sha256:${"a".repeat(64)}`,
                finished_at: status === "succeeded" ? new Date() : null,
                preview_expires_at: new Date(Date.now() + 86400000),
                deleted_at:
                    state === "deleted" ? new Date(Date.now() - (recent ? 1000 : 86400000)) : null,
            })
            .execute();
        await trx
            .insertInto("hostname_reservation")
            .values({
                hostname,
                owner_kind: "deployment",
                owner_id: id,
                organization_id: org,
            })
            .execute();
        await trx
            .insertInto("app_name_reservation")
            .values({
                app_name: appName,
                owner_kind: "deployment",
                owner_id: id,
                organization_id: org,
            })
            .execute();
    });
    return id;
}

describe("deployment artifact pins", () => {
    it.each([
        ["active", "succeeded", false, false],
        ["deleted", "reconciliation-needed", false, false],
        ["deleted", "succeeded", true, false],
        ["deleted", "succeeded", false, true],
    ] as const)(
        "applies state=%s, status=%s, recent=%s retention",
        async (state, status, recent, eligible) => {
            const row = await artifact();
            await pin(row.id, state, status, recent);
            const result = await collectArtifacts(source.db, { dataDir, retentionSeconds: 3600 });
            expect(result.collected).toEqual(eligible ? [row.id] : []);
            const stored = await source.db
                .selectFrom("artifact")
                .select("collected_at")
                .where("id", "=", row.id)
                .executeTakeFirstOrThrow();
            expect(stored.collected_at !== null).toBe(eligible);
            if (eligible) await expect(fs.stat(row.file)).rejects.toMatchObject({ code: "ENOENT" });
            else expect((await fs.stat(row.file)).isFile()).toBe(true);
        },
    );

    it("collects an old unreferenced upload without any legacy table", async () => {
        const row = await artifact();
        expect(
            (await collectArtifacts(source.db, { dataDir, retentionSeconds: 3600 })).collected,
        ).toEqual([row.id]);
    });

    it("refuses collection and sweep before any filesystem/database mutation while recovery is blocked", async () => {
        const row = await artifact();
        await markDeploymentRecoveryBlocked(dataDir);
        await expect(collectArtifacts(source.db, { dataDir, retentionSeconds: 0 })).rejects.toThrow(
            /blocked/,
        );
        await expect(
            sweepOrphanArtifactFiles(source.db, { dataDir, retentionSeconds: 0 }),
        ).rejects.toThrow(/blocked/);
        expect((await fs.stat(row.file)).isFile()).toBe(true);
        expect(
            (
                await source.db
                    .selectFrom("artifact")
                    .select("collected_at")
                    .where("id", "=", row.id)
                    .executeTakeFirstOrThrow()
            ).collected_at,
        ).toBeNull();
    });

    it("preserves cursor progress across bounded orphan sweeps so live prefixes do not starve later orphans", async () => {
        const live = await artifact();
        const ownerDir = path.dirname(live.file);
        const orphanName = `${"f".repeat(64)}.tar.gz`;
        const orphanFile = path.join(ownerDir, orphanName);
        await fs.writeFile(orphanFile, Buffer.from("orphan"));
        const oldTime = new Date(Date.now() - 86_400_000);
        await fs.utimes(orphanFile, oldTime, oldTime);

        const first = await sweepOrphanArtifactFiles(source.db, {
            dataDir,
            retentionSeconds: 3600,
            maxFiles: 1,
        });
        expect(first.removed).toBe(0);
        expect(first.nextCursor).toBeTruthy();

        const second = await sweepOrphanArtifactFiles(source.db, {
            dataDir,
            retentionSeconds: 3600,
            maxFiles: 1,
            cursor: first.nextCursor,
        });
        expect(second.removed).toBe(1);
        expect(second.nextCursor).toBeNull();
        await expect(fs.stat(orphanFile)).rejects.toMatchObject({ code: "ENOENT" });
        expect((await fs.stat(live.file)).isFile()).toBe(true);
    });

    it("stops scanning immediately when its AbortSignal is aborted", async () => {
        await artifact();
        const controller = new AbortController();
        controller.abort();
        await expect(
            sweepOrphanArtifactFiles(source.db, {
                dataDir,
                retentionSeconds: 0,
                signal: controller.signal,
            }),
        ).rejects.toThrow();
    });

    it("deletes unreferenced artifacts of a deleted deployment on demand and skips shared live ones", async () => {
        const settings = parseDeploymentConfig({
            LAUNCHPAD_DEPLOYMENTS: "on",
            LAUNCHPAD_APPS_DOMAIN: "apps.example.org",
            LAUNCHPAD_BASE_URL: "https://launchpad.example.net",
        });
        await source.db
            .insertInto("member")
            .values({
                id: randomUUID(),
                organizationId: org,
                userId: actor,
                role: "owner",
                createdAt: new Date(),
            })
            .execute();

        const principal = { userId: actor, instanceRole: "user" as const };
        const own = await artifact("own-archive");
        const shared = await artifact("shared-archive");

        const activeDep = await pin(shared.id, "active", "succeeded", false);
        const deletedDep = await pin(own.id, "deleted", "succeeded", true);
        const deletedSharedDep = await pin(shared.id, "deleted", "succeeded", true);

        // Refuses active deployments.
        await expect(
            deleteDeletedDeploymentArtifacts(source.db, principal, org, activeDep, {
                dataDir,
                settings,
            }),
        ).rejects.toMatchObject({ code: "conflict" });

        // Collects unreferenced artifact of a deleted deployment immediately.
        const res = await deleteDeletedDeploymentArtifacts(source.db, principal, org, deletedDep, {
            dataDir,
            settings,
        });
        expect(res).toEqual({
            deploymentId: deletedDep,
            collected: [own.id],
            skipped: [],
        });
        await expect(fs.stat(own.file)).rejects.toMatchObject({ code: "ENOENT" });

        // Skips shared artifact still referenced by an active deployment.
        const sharedRes = await deleteDeletedDeploymentArtifacts(
            source.db,
            principal,
            org,
            deletedSharedDep,
            { dataDir, settings },
        );
        expect(sharedRes).toEqual({
            deploymentId: deletedSharedDep,
            collected: [],
            skipped: [shared.id],
        });
        expect((await fs.stat(shared.file)).isFile()).toBe(true);
    });

    it("lets only the instance operator trigger on-demand GC", async () => {
        const settings = parseDeploymentConfig({
            LAUNCHPAD_DEPLOYMENTS: "on",
            LAUNCHPAD_APPS_DOMAIN: "apps.example.org",
            LAUNCHPAD_BASE_URL: "https://launchpad.example.net",
        });
        const row = await artifact("gc-archive");
        await pin(row.id, "deleted", "succeeded", true);

        await expect(
            runGarbageCollection(
                source.db,
                { userId: actor, instanceRole: "user" },
                {},
                { dataDir, settings },
            ),
        ).rejects.toMatchObject({ code: "forbidden" });

        const result = await runGarbageCollection(
            source.db,
            { userId: actor, instanceRole: "operator" },
            { artifactRetention: "0s" },
            { dataDir, settings },
        );
        expect(result.artifactsCollected).toBe(1);
        await expect(fs.stat(row.file)).rejects.toMatchObject({ code: "ENOENT" });
    });
});
