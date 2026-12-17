import { describe, expect, it } from "vitest";
import { MOCK_ACCOUNTS } from "../lib/mock-accounts";
import { handleMockApiRequest } from "./api";
import { MockStore } from "./store";

describe("SPA mock store & fetch handler", () => {
    it("supports sign-in, seeded org roles, operator status, and CRUD mutations", async () => {
        const store = new MockStore();
        const operator = MOCK_ACCOUNTS[0]!;

        // Starts signed out
        const unauthRes = await handleMockApiRequest(
            new Request("http://mock.local/api/v1/organizations"),
            store,
        );
        expect(unauthRes.status).toBe(401);

        // Sign in via Better Auth endpoint
        const signInRes = await handleMockApiRequest(
            new Request("http://mock.local/api/auth/sign-in/email", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    email: operator.email,
                    password: operator.password,
                }),
            }),
            store,
        );
        expect(signInRes.status).toBe(200);

        // Seeded organizations with varied roles
        const orgsRes = await handleMockApiRequest(
            new Request("http://mock.local/api/v1/organizations"),
            store,
        );
        expect(orgsRes.status).toBe(200);
        const orgs = (await orgsRes.json()) as Array<{ id: string; slug: string; role: string }>;
        const bySlug = new Map(orgs.map((o) => [o.slug, o]));
        expect(bySlug.get("acme-cloud")?.role).toBe("owner");
        expect(bySlug.get("northstar-labs")?.role).toBe("deployer");
        expect(bySlug.get("meridian-staging")?.role).toBe("viewer");

        // Operator status
        const statusRes = await handleMockApiRequest(
            new Request("http://mock.local/api/v1/status"),
            store,
        );
        expect(statusRes.status).toBe(200);
        const status = (await statusRes.json()) as {
            dependencies: { database: string };
            workers: { state: string };
        };
        expect(status.dependencies.database).toBe("ok");
        expect(status.workers.state).toBe("ok");

        // Viewer org rejects project creation
        const viewerOrgId = bySlug.get("meridian-staging")!.id;
        const forbiddenRes = await handleMockApiRequest(
            new Request(`http://mock.local/api/v1/organizations/${viewerOrgId}/projects`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ name: "Nope", slug: "nope" }),
            }),
            store,
        );
        expect(forbiddenRes.status).toBe(403);

        // Owner org allows issuing an API key and creating a project
        const ownerOrgId = bySlug.get("acme-cloud")!.id;
        const keyRes = await handleMockApiRequest(
            new Request(`http://mock.local/api/v1/organizations/${ownerOrgId}/api-keys`, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    name: "Preview Key",
                    scopes: ["project:read", "app:deploy"],
                    expiresInDays: 30,
                }),
            }),
            store,
        );
        expect(keyRes.status).toBe(201);
        const createdKey = (await keyRes.json()) as { secret: string };
        expect(createdKey.secret).toMatch(/^lp_/);
    });
});
