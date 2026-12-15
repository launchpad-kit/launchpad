import { createTestDatabase } from "@launchpad-kit/database/testing";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp, createDeployment, parseDeploymentConfig } from "../index";
import {
    deleteProjectEnvVar,
    listProjectEnvVars,
    readDecryptedUnitEnv,
    setProjectEnvVar,
    snapshotProjectEnvForDeployment,
} from "../env-vars";
import { createOrganization } from "../organizations";
import { createProject } from "../projects";
import { parseSecretsKeyring } from "../secrets";
import { uploadArtifact } from "../artifacts";
import { SITE, tarGz } from "../testing/tar-fixtures";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

let testDb: Awaited<ReturnType<typeof createTestDatabase>>;
let dataDir: string;

beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "lp-env-vars-"));
    testDb = await createTestDatabase();
    await testDb.migrate();
});

afterEach(async () => {
    await testDb?.destroy();
    await fs.rm(dataDir, { recursive: true, force: true });
});

describe("encrypted project env vars and immutable deployment snapshots", () => {
    it("encrypts at rest, masks secrets on read, never audits plaintext, and snapshots immutably per deployment", async () => {
        const keyring = parseSecretsKeyring(`k1:${"a".repeat(64)}`);
        const actor = { userId: randomUUID(), instanceRole: "operator" as const };
        await testDb.db
            .insertInto("user")
            .values({
                id: actor.userId,
                name: "Owner",
                email: "owner@example.com",
                emailVerified: true,
                role: "operator",
            })
            .execute();
        const org = await createOrganization(testDb.db, actor, {
            name: "Acme",
            slug: "acme",
            ownerEmail: "owner@example.com",
        });
        const project = await createProject(testDb.db, actor, org.id, {
            name: "Web",
            slug: "web",
        });

        // Set project-wide plain var, project-wide secret, and unit-specific override.
        const plain = await setProjectEnvVar(
            testDb.db,
            actor,
            org.id,
            project.id,
            { key: "PUBLIC_URL", value: "https://example.com", secret: false },
            keyring,
        );
        expect(plain.value).toBe("https://example.com");

        const secret = await setProjectEnvVar(
            testDb.db,
            actor,
            org.id,
            project.id,
            { key: "API_TOKEN", value: "tok_live_supersecret", secret: true },
            keyring,
        );
        expect(secret.value).toBeNull();

        await setProjectEnvVar(
            testDb.db,
            actor,
            org.id,
            project.id,
            { key: "API_TOKEN", value: "tok_api_unit_override", secret: true, unitName: "api" },
            keyring,
        );

        // Listed secrets are masked; audit events never contain plaintext.
        const listed = await listProjectEnvVars(testDb.db, actor, org.id, project.id, keyring);
        expect(listed.map((v) => [v.unitName, v.key, v.value])).toEqual([
            ["", "API_TOKEN", null],
            ["", "PUBLIC_URL", "https://example.com"],
            ["api", "API_TOKEN", null],
        ]);
        const audits = await testDb.db.selectFrom("audit_event").select("detail").execute();
        for (const a of audits) {
            expect(a.detail ?? "").not.toContain("tok_live_supersecret");
            expect(a.detail ?? "").not.toContain("tok_api_unit_override");
        }

        // Create a deployment and snapshot env vars for `api` and `ssr`.
        const deps = {
            dataDir,
            settings: parseDeploymentConfig({
                LAUNCHPAD_DEPLOYMENTS: "on",
                LAUNCHPAD_BASE_URL: "https://manage.example.org",
                LAUNCHPAD_APPS_DOMAIN: "sites.example.net",
            }),
        };
        const app = await createApp(testDb.db, actor, org.id, project.id, { slug: "app" }, deps);
        const bytes = tarGz(SITE);
        const artifact = await uploadArtifact(
            testDb.db,
            actor,
            org.id,
            new ReadableStream({
                start(c) {
                    c.enqueue(bytes);
                    c.close();
                },
            }),
            { contentLength: bytes.length, projectId: project.id },
            { dataDir, limits: {} },
        );
        const dep = await createDeployment(
            testDb.db,
            actor,
            org.id,
            app.id,
            { artifactId: artifact.id },
            deps,
        );

        await snapshotProjectEnvForDeployment(
            testDb.db,
            org.id,
            project.id,
            dep.id,
            ["api", "ssr"],
            keyring,
        );

        // Mutating/deleting project env var after snapshot does NOT affect the deployment snapshot.
        await deleteProjectEnvVar(testDb.db, actor, org.id, project.id, "API_TOKEN", "api");

        expect(await readDecryptedUnitEnv(testDb.db, dep.id, "api", keyring)).toEqual({
            API_TOKEN: "tok_api_unit_override",
            PUBLIC_URL: "https://example.com",
        });
        expect(await readDecryptedUnitEnv(testDb.db, dep.id, "ssr", keyring)).toEqual({
            API_TOKEN: "tok_live_supersecret",
            PUBLIC_URL: "https://example.com",
        });
    });
});
