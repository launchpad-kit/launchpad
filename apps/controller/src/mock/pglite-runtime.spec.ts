import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MOCK_ACCOUNTS } from "../lib/mock-accounts";
import { dispatchMockRequest } from "./fetch";
import { createMockRuntime, type MockRuntime } from "./runtime.mock";

describe("PGlite mock runtime", () => {
    let runtime: MockRuntime;
    let dataDir: string;

    beforeAll(async () => {
        dataDir = mkdtempSync(path.join(os.tmpdir(), "launchpad-pglite-mock-"));
        runtime = await createMockRuntime({ dataDir });
    }, 30_000);

    afterAll(async () => {
        await runtime?.destroy();
        if (dataDir) {
            rmSync(dataDir, { recursive: true, force: true });
        }
    });

    function callApi(apiPath: string, init?: RequestInit) {
        return dispatchMockRequest(runtime, `http://mock.launchpad.local${apiPath}`, init);
    }

    it("boots PGlite with static migrations, seeds organizations, and serves real API routes", async () => {
        const ready = await callApi("/api/ready");
        expect(ready.status).toBe(200);

        const me = await callApi("/api/v1/me");
        expect(me.status).toBe(200);
        const meBody = (await me.json()) as { email: string; role: string };
        expect(meBody.email).toBe(MOCK_ACCOUNTS[0]!.email);
        expect(meBody.role).toBe("operator");

        const orgs = await callApi("/api/v1/organizations");
        expect(orgs.status).toBe(200);
        const orgList = (await orgs.json()) as Array<{ id: string; slug: string; role: string }>;
        expect(orgList.map((o) => `${o.slug}:${o.role}`).sort()).toEqual([
            "acme-cloud:owner",
            "meridian-staging:viewer",
            "northstar-labs:deployer",
        ]);
    });

    it("enforces permission gating when signing in as a viewer", async () => {
        const viewer = MOCK_ACCOUNTS[3]!;
        const signIn = await callApi("/api/auth/sign-in/email", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ email: viewer.email, password: viewer.password }),
        });
        expect(signIn.status).toBe(200);

        const orgs = (await (await callApi("/api/v1/organizations")).json()) as Array<{
            id: string;
            slug: string;
            role: string;
        }>;
        expect(orgs).toHaveLength(1);
        expect(orgs[0]!.role).toBe("viewer");

        // Viewer cannot create a project.
        const denied = await callApi(`/api/v1/organizations/${orgs[0]!.id}/projects`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: "Blocked", slug: "blocked" }),
        });
        expect(denied.status).toBe(403);

        // Viewer cannot read operator status.
        const statusDenied = await callApi("/api/v1/status");
        expect(statusDenied.status).toBe(403);
    });

    it("creates real projects and API keys in PGlite as owner", async () => {
        const operator = MOCK_ACCOUNTS[0]!;
        const signIn = await callApi("/api/auth/sign-in/email", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ email: operator.email, password: operator.password }),
        });
        expect(signIn.status).toBe(200);

        const orgs = (await (await callApi("/api/v1/organizations")).json()) as Array<{
            id: string;
            slug: string;
        }>;
        const acme = orgs.find((o) => o.slug === "acme-cloud")!;

        const createdProject = await callApi(`/api/v1/organizations/${acme.id}/projects`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: "Browser SQL", slug: "browser-sql" }),
        });
        expect(createdProject.status).toBe(201);

        const createdKey = await callApi(`/api/v1/organizations/${acme.id}/api-keys`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                name: "PGlite Key",
                scopes: ["organization:read", "project:read"],
                expiresInDays: 30,
            }),
        });
        expect(createdKey.status).toBe(201);
        const keyBody = (await createdKey.json()) as { secret: string };
        expect(keyBody.secret).toMatch(/^lp_/);

        // Authenticate with the newly created API key against PGlite.
        const keyInfo = await callApi("/api/v1/key", {
            headers: { authorization: `Bearer ${keyBody.secret}` },
        });
        expect(keyInfo.status).toBe(200);
    });
});
