import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { sql } from "kysely";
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
    });

    afterAll(() => {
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

    it("preserves Cookie, Origin, and Content-Length when Request strips forbidden headers", async () => {
        const OriginalRequest = globalThis.Request;
        const FORBIDDEN = new Set(["cookie", "origin", "content-length"]);
        class BrowserGuardedRequest extends OriginalRequest {
            constructor(input: RequestInfo | URL, init?: RequestInit) {
                const sanitized = new Headers(
                    init?.headers ?? (input instanceof OriginalRequest ? input.headers : undefined),
                );
                for (const name of FORBIDDEN) {
                    sanitized.delete(name);
                }
                super(input, { ...init, headers: sanitized });
            }
        }
        globalThis.Request = BrowserGuardedRequest as typeof globalThis.Request;
        try {
            const me = await callApi("/api/v1/me");
            expect(me.status).toBe(200);

            const operator = MOCK_ACCOUNTS[0]!;
            const signIn = await callApi("/api/auth/sign-in/email", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ email: operator.email, password: operator.password }),
            });
            expect(signIn.status).toBe(200);
        } finally {
            globalThis.Request = OriginalRequest;
        }
    });

    it("forwards Request objects, honors AbortSignal, validates auth payloads, and paginates cursors", async () => {
        // Paginated query exercises browser-safe base64url cursor encoding/decoding.
        const page = await callApi("/api/v1/organizations?limit=1");
        expect(page.status).toBe(200);
        expect(page.headers.get("link")).toContain("cursor=");

        // Non-string auth payload returns 400 rather than throwing or coercing.
        const badSignIn = await callApi("/api/auth/sign-in/email", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ email: 12345, password: 67890 }),
        });
        expect(badSignIn.status).toBe(400);

        // Pre-aborted signal rejects before dispatching.
        const controller = new AbortController();
        controller.abort(new DOMException("Cancelled", "AbortError"));
        await expect(callApi("/api/v1/me", { signal: controller.signal })).rejects.toThrow(
            "Cancelled",
        );

        // Explicit `signal: null` overrides an aborted Request.signal.
        const abortedReq = new Request("http://mock.launchpad.local/api/v1/me", {
            signal: controller.signal,
        });
        const clearedRes = await dispatchMockRequest(runtime, abortedReq, { signal: null });
        expect(clearedRes.status).toBe(200);

        // Passing a Request object preserves method without separate init.
        const signOutReq = new Request("http://mock.launchpad.local/api/auth/sign-out", {
            method: "POST",
        });
        const signOutRes = await dispatchMockRequest(runtime, signOutReq);
        expect(signOutRes.status).toBe(200);
    });

    it("rejects commits when PostgreSQL rolls back an aborted transaction", async () => {
        await expect(
            runtime.db.transaction().execute(async (trx) => {
                try {
                    await sql`select 1 / 0`.execute(trx);
                } catch {
                    // Swallow statement error to verify commitTransaction rejects ROLLBACK.
                }
            }),
        ).rejects.toThrow(/rolled back/i);
    });

    it("manages hierarchical runtime settings (global -> org), child policies, clamping, and reset", async () => {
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

        // 1. Inspect global settings: all 12 seeded settings are visible.
        const globalRes = await callApi("/api/v1/settings");
        expect(globalRes.status).toBe(200);
        const globalList = (await globalRes.json()) as {
            items: Array<{ meta: { key: string }; effectiveValue: unknown; source: string }>;
        };
        expect(globalList.items.length).toBeGreaterThanOrEqual(12);

        // 2. Set global deployments.maxPerApp = 20, then org override = 15.
        const setGlobal = await callApi("/api/v1/settings/deployments.maxPerApp", {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ value: 20, childPolicy: "editable" }),
        });
        expect(setGlobal.status).toBe(200);

        const setOrg = await callApi(
            `/api/v1/organizations/${acme.id}/settings/deployments.maxPerApp`,
            {
                method: "PATCH",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ value: 15 }),
            },
        );
        expect(setOrg.status).toBe(200);

        // 3. Lower global to 10: org effectiveValue clamps to 10 immediately at read time.
        const tightenGlobal = await callApi("/api/v1/settings/deployments.maxPerApp", {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ value: 10 }),
        });
        expect(tightenGlobal.status).toBe(200);

        const orgInspect = await callApi(`/api/v1/organizations/${acme.id}/settings`);
        expect(orgInspect.status).toBe(200);
        const orgList = (await orgInspect.json()) as {
            items: Array<{
                meta: { key: string };
                effectiveValue: unknown;
                bounds: { max?: number };
            }>;
        };
        const maxPerApp = orgList.items.find((i) => i.meta.key === "deployments.maxPerApp")!;
        expect(maxPerApp.effectiveValue).toBe(10);
        expect(maxPerApp.bounds.max).toBe(10);

        // 4. Hide a setting at global scope: omitted from org inspection and 404 on PATCH.
        const hideRes = await callApi("/api/v1/settings/deployments.autoEvictOnMax", {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ childPolicy: "hidden" }),
        });
        expect(hideRes.status).toBe(200);

        const orgAfterHide = (await (
            await callApi(`/api/v1/organizations/${acme.id}/settings`)
        ).json()) as { items: Array<{ meta: { key: string } }> };
        expect(orgAfterHide.items.some((i) => i.meta.key === "deployments.autoEvictOnMax")).toBe(
            false,
        );

        const hiddenPatch = await callApi(
            `/api/v1/organizations/${acme.id}/settings/deployments.autoEvictOnMax`,
            {
                method: "PATCH",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ value: true }),
            },
        );
        expect(hiddenPatch.status).toBe(404);
        const hiddenDelete = await callApi(
            `/api/v1/organizations/${acme.id}/settings/deployments.autoEvictOnMax`,
            { method: "DELETE" },
        );
        expect(hiddenDelete.status).toBe(404);

        // 5. Project-scope and app-scope first-write, update, and reset (exercises all 4 ON CONFLICT indexes).
        const projects = (await (
            await callApi(`/api/v1/organizations/${acme.id}/projects`)
        ).json()) as Array<{ id: string }>;
        const proj = projects[0]!;
        const setProj = await callApi(
            `/api/v1/organizations/${acme.id}/projects/${proj.id}/settings/deployments.maxPerApp`,
            {
                method: "PATCH",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ value: 8 }),
            },
        );
        expect(setProj.status).toBe(200);
        expect(((await setProj.json()) as { effectiveValue: unknown }).effectiveValue).toBe(8);

        const apps = (await (
            await callApi(`/api/v1/organizations/${acme.id}/apps?projectId=${proj.id}`)
        ).json()) as Array<{ id: string; projectId: string }>;
        const app = apps.find((a) => a.projectId === proj.id)!;
        const setApp = await callApi(
            `/api/v1/organizations/${acme.id}/projects/${proj.id}/apps/${app.id}/settings/deployments.maxPerApp`,
            {
                method: "PATCH",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ value: 5 }),
            },
        );
        expect(setApp.status).toBe(200);
        expect(((await setApp.json()) as { effectiveValue: unknown }).effectiveValue).toBe(5);

        expect(
            (
                await callApi(
                    `/api/v1/organizations/${acme.id}/projects/${proj.id}/apps/${app.id}/settings/deployments.maxPerApp`,
                    { method: "DELETE" },
                )
            ).status,
        ).toBe(200);
        expect(
            (
                await callApi(
                    `/api/v1/organizations/${acme.id}/projects/${proj.id}/settings/deployments.maxPerApp`,
                    { method: "DELETE" },
                )
            ).status,
        ).toBe(200);

        // 6. Org hiding a setting from descendants does not lock out the org itself.
        const orgHide = await callApi(
            `/api/v1/organizations/${acme.id}/settings/deployments.maxPerApp`,
            {
                method: "PATCH",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ childPolicy: "hidden" }),
            },
        );
        expect(orgHide.status).toBe(200);
        expect(
            (
                await callApi(
                    `/api/v1/organizations/${acme.id}/projects/${proj.id}/settings/deployments.maxPerApp`,
                    {
                        method: "PATCH",
                        headers: { "content-type": "application/json" },
                        body: JSON.stringify({ value: 5 }),
                    },
                )
            ).status,
        ).toBe(404);
        // Org can still update and reset its own hidden-for-children override.
        expect(
            (
                await callApi(`/api/v1/organizations/${acme.id}/settings/deployments.maxPerApp`, {
                    method: "PATCH",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ value: 9 }),
                })
            ).status,
        ).toBe(200);
        expect(
            (
                await callApi(`/api/v1/organizations/${acme.id}/settings/deployments.maxPerApp`, {
                    method: "DELETE",
                })
            ).status,
        ).toBe(200);

        // 7. Reset remaining global overrides cleanly.
        expect(
            (await callApi("/api/v1/settings/deployments.maxPerApp", { method: "DELETE" })).status,
        ).toBe(200);
        expect(
            (await callApi("/api/v1/settings/deployments.autoEvictOnMax", { method: "DELETE" }))
                .status,
        ).toBe(200);
    });
});
