import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DeploymentStatus } from "@launchpad-kit/database";
import { createTestDatabase } from "@launchpad-kit/database/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { artifactStorageKey, resolveArtifactPath } from "../artifacts";
import { DeploymentRecoveryError, markDeploymentRecoveryBlocked } from "../deployment-recovery";
import { enqueueExpiredDeployments } from "../deployment-retention";

let source: Awaited<ReturnType<typeof createTestDatabase>>;
let dataDir: string;
let actor: string;
let org: string;
let project: string;
let app: string;
let artifactId: string;

beforeEach(async () => {
    source = await createTestDatabase();
    await source.migrate();
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "lp-retention-"));
    actor = randomUUID();
    org = randomUUID();
    await source.db
        .insertInto("user")
        .values({
            id: actor,
            name: "Owner",
            email: "retention@example.invalid",
            emailVerified: true,
            role: "operator",
        })
        .execute();
    await source.db
        .insertInto("organization")
        .values({
            id: org,
            name: "Retention",
            slug: "retention",
            createdAt: new Date(),
        })
        .execute();
    project = (
        await source.db
            .insertInto("project")
            .values({
                organization_id: org,
                created_by: actor,
                slug: "site",
                name: "Site",
            })
            .returning("id")
            .executeTakeFirstOrThrow()
    ).id;
    app = (
        await source.db
            .insertInto("app")
            .values({
                organization_id: org,
                project_id: project,
                slug: "site",
                created_by: actor,
            })
            .returning("id")
            .executeTakeFirstOrThrow()
    ).id;
    const content = Buffer.from("archive");
    const digest = createHash("sha256").update(content).digest("hex");
    const storageKey = artifactStorageKey(org, digest);
    const file = resolveArtifactPath(dataDir, storageKey);
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.writeFile(file, content);
    artifactId = (
        await source.db
            .insertInto("artifact")
            .values({
                organization_id: org,
                created_by: actor,
                digest,
                storage_key: storageKey,
                size_bytes: content.length,
                expanded_bytes: content.length,
                entry_count: 1,
            })
            .returning("id")
            .executeTakeFirstOrThrow()
    ).id;
});

afterEach(async () => {
    await source?.destroy();
    if (dataDir) await fs.rm(dataDir, { recursive: true, force: true });
});

async function seedDeployment(opts: {
    appId?: string;
    status?: DeploymentStatus;
    previewExpiresAt: Date;
    lastUnpinnedAt?: Date | null;
}) {
    const id = randomUUID();
    const short = id.replaceAll("-", "").slice(0, 10);
    const appName = `lp-${short}`;
    const hostname = `site-${short}-deploy.sites.example.net`;
    const status = opts.status ?? "succeeded";
    const succeeded = status === "succeeded";
    const targetApp = opts.appId ?? app;
    await source.db.transaction().execute(async (trx) => {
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
            .insertInto("dokku_name_reservation")
            .values({
                app_name: appName,
                owner_kind: "deployment",
                owner_id: id,
                organization_id: org,
            })
            .execute();
        await trx
            .insertInto("deployment")
            .values({
                id,
                organization_id: org,
                app_id: targetApp,
                artifact_id: artifactId,
                app_name: appName,
                hostname,
                status,
                image_tag: succeeded ? `dokku/${appName}:v1` : null,
                image_id: succeeded ? `sha256:${"a".repeat(64)}` : null,
                finished_at:
                    status === "succeeded" || status === "failed" || status === "cancelled"
                        ? new Date()
                        : null,
                requested_by: actor,
                preview_expires_at: opts.previewExpiresAt,
                last_unpinned_at: opts.lastUnpinnedAt ?? null,
            })
            .execute();
    });
    return id;
}

async function seedAlias(opts: {
    slug: string;
    targetDeploymentId: string | null;
    state: "unbound" | "bound" | "binding" | "binding-uncertain";
}) {
    const id = randomUUID();
    const short = id.replaceAll("-", "").slice(0, 8);
    const hostname = `view-${opts.slug}-${short}.sites.example.net`;
    const bound = opts.state === "bound";
    await source.db.transaction().execute(async (trx) => {
        await trx
            .insertInto("hostname_reservation")
            .values({
                hostname,
                owner_kind: "alias",
                owner_id: id,
                organization_id: org,
            })
            .execute();
        await trx
            .insertInto("app_alias")
            .values({
                id,
                organization_id: org,
                app_id: app,
                slug: opts.slug,
                hostname,
                target_deployment_id: opts.targetDeploymentId,
                state: opts.state,
                reserved_generation: bound ? "1" : "0",
                committed_generation: bound ? "1" : "0",
                created_by: actor,
            })
            .execute();
    });
    return id;
}

describe("enqueueExpiredDeployments", () => {
    const past = (secondsAgo: number) => new Date(Date.now() - secondsAgo * 1000);
    const future = (secondsAhead: number) => new Date(Date.now() + secondsAhead * 1000);

    it("queues deletion with reason=expired for finished unpinned deployments past deadline", async () => {
        const expiredSucceeded = await seedDeployment({
            status: "succeeded",
            previewExpiresAt: past(60),
        });
        const expiredFailed = await seedDeployment({
            status: "failed",
            previewExpiresAt: past(30),
        });
        const expiredCancelled = await seedDeployment({
            status: "cancelled",
            previewExpiresAt: past(10),
        });
        const live = await seedDeployment({
            status: "succeeded",
            previewExpiresAt: future(3600),
        });

        const { queued } = await enqueueExpiredDeployments(source.db, {
            dataDir,
            rollbackRetentionSeconds: 3600,
        });

        expect(queued).toEqual([expiredSucceeded, expiredFailed, expiredCancelled]);

        const ops = await source.db
            .selectFrom("deployment_deletion_operation")
            .select(["deployment_id", "reason", "status", "requested_by"])
            .orderBy("created_at")
            .execute();
        expect(ops).toEqual([
            {
                deployment_id: expiredSucceeded,
                reason: "expired",
                status: "queued",
                requested_by: null,
            },
            {
                deployment_id: expiredFailed,
                reason: "expired",
                status: "queued",
                requested_by: null,
            },
            {
                deployment_id: expiredCancelled,
                reason: "expired",
                status: "queued",
                requested_by: null,
            },
        ]);

        const liveRow = await source.db
            .selectFrom("deployment")
            .select("desired_state")
            .where("id", "=", live)
            .executeTakeFirstOrThrow();
        expect(liveRow.desired_state).toBe("active");

        const audit = await source.db
            .selectFrom("audit_event")
            .select(["actor", "action", "target_id"])
            .where("action", "=", "deployment.expiry-queued")
            .execute();
        expect(audit).toHaveLength(3);
        expect(audit.every((a) => a.actor === "system")).toBe(true);
    });

    it("never queues unfinished, reconciliation-needed, or shutting-down-app deployments", async () => {
        await seedDeployment({ status: "queued", previewExpiresAt: past(600) });

        const app2 = (
            await source.db
                .insertInto("app")
                .values({
                    organization_id: org,
                    project_id: project,
                    slug: "held-app",
                    created_by: actor,
                })
                .returning("id")
                .executeTakeFirstOrThrow()
        ).id;
        await seedDeployment({
            appId: app2,
            status: "reconciliation-needed",
            previewExpiresAt: past(600),
        });

        const app3 = (
            await source.db
                .insertInto("app")
                .values({
                    organization_id: org,
                    project_id: project,
                    slug: "closing-app",
                    state: "shutting-down",
                    created_by: actor,
                })
                .returning("id")
                .executeTakeFirstOrThrow()
        ).id;
        await seedDeployment({
            appId: app3,
            status: "succeeded",
            previewExpiresAt: past(600),
        });

        const { queued } = await enqueueExpiredDeployments(source.db, {
            dataDir,
            rollbackRetentionSeconds: 0,
        });
        expect(queued).toEqual([]);
    });

    it("honors max(preview_expires_at, last_unpinned_at + rollbackRetentionSeconds)", async () => {
        // Preview expired, but unpinned recently (within 3600s rollback window) -> keep!
        const withinRollback = await seedDeployment({
            previewExpiresAt: past(86_400),
            lastUnpinnedAt: past(60),
        });
        // Unpinned long ago, but preview deadline is still in the future -> keep!
        const withinPreview = await seedDeployment({
            previewExpiresAt: future(3600),
            lastUnpinnedAt: past(86_400),
        });
        // Both deadlines have passed -> queue!
        const pastBoth = await seedDeployment({
            previewExpiresAt: past(86_400),
            lastUnpinnedAt: past(7200),
        });

        const { queued } = await enqueueExpiredDeployments(source.db, {
            dataDir,
            rollbackRetentionSeconds: 3600,
        });
        expect(queued).toEqual([pastBoth]);

        const stillActive = await source.db
            .selectFrom("deployment")
            .select(["id", "desired_state"])
            .where("id", "in", [withinRollback, withinPreview])
            .execute();
        expect(stillActive.every((r) => r.desired_state === "active")).toBe(true);
    });

    it("protects alias-pinned and open-promotion-pinned deployments without starving unpinned ones", async () => {
        // Alias-pinned even with a stale last_unpinned_at in the past (`stale-unpin` safety).
        const aliased = await seedDeployment({
            previewExpiresAt: past(86_400),
            lastUnpinnedAt: past(86_400),
        });
        const aliasId = await seedAlias({
            slug: "prod",
            targetDeploymentId: aliased,
            state: "bound",
        });

        // Pinned as desired target of an open promotion operation.
        const promoTarget = await seedDeployment({
            previewExpiresAt: past(86_400),
        });
        await source.db
            .insertInto("promotion_operation")
            .values({
                organization_id: org,
                app_id: app,
                alias_id: aliasId,
                action: "bind",
                expected_generation: "1",
                generation: "2",
                previous_target_deployment_id: aliased,
                desired_target_deployment_id: promoTarget,
                idempotency_key: "pin-test",
                status: "reconciliation-needed",
                requested_by: actor,
            })
            .execute();

        // Unpinned expired deployment must still be found and queued.
        const unpinned = await seedDeployment({
            previewExpiresAt: past(100),
        });

        const { queued } = await enqueueExpiredDeployments(source.db, {
            dataDir,
            rollbackRetentionSeconds: 60,
        });
        expect(queued).toEqual([unpinned]);
    });

    it("rechecks pins and desired_state under lock when a concurrent mutation races after candidate selection", async () => {
        const candidateId = await seedDeployment({
            previewExpiresAt: past(3600),
        });

        const { queued } = await enqueueExpiredDeployments(source.db, {
            dataDir,
            rollbackRetentionSeconds: 60,
            afterCandidate: async (id) => {
                // Concurrent promotion pins the deployment right before locks are acquired.
                await seedAlias({
                    slug: "race",
                    targetDeploymentId: id,
                    state: "bound",
                });
            },
        });
        expect(queued).toEqual([]);

        const row = await source.db
            .selectFrom("deployment")
            .select("desired_state")
            .where("id", "=", candidateId)
            .executeTakeFirstOrThrow();
        expect(row.desired_state).toBe("active");
    });

    it("refuses to run while deployment recovery is blocked", async () => {
        await seedDeployment({ previewExpiresAt: past(3600) });
        await markDeploymentRecoveryBlocked(dataDir);

        await expect(
            enqueueExpiredDeployments(source.db, {
                dataDir,
                rollbackRetentionSeconds: 0,
            }),
        ).rejects.toBeInstanceOf(DeploymentRecoveryError);
    });
});
