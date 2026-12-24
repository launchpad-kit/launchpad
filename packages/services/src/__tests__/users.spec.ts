import { randomUUID } from "node:crypto";
import { createTestDatabase } from "@launchpad-kit/database/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authenticateApiKey, createApiKey } from "../api-keys";
import type { Principal } from "../authorization";
import { ServiceError } from "../errors";
import { createOrganization } from "../organizations";
import { createProject } from "../projects";
import { changeUserRole, deleteUser, disableUser, enableUser, listUsersPage } from "../users";

let testDb: Awaited<ReturnType<typeof createTestDatabase>>;

beforeAll(async () => {
    testDb = await createTestDatabase();
    await testDb.migrate();
});
afterAll(async () => {
    await testDb.destroy();
});

async function seedUser(input: {
    email: string;
    name: string;
    role?: "user" | "support" | "operator";
    emailVerified?: boolean;
}) {
    const id = randomUUID();
    await testDb.db
        .insertInto("user")
        .values({
            id,
            email: input.email,
            name: input.name,
            role: input.role ?? "user",
            emailVerified: input.emailVerified ?? true,
            image: null,
        })
        .execute();
    return {
        id,
        email: input.email,
        principal: { userId: id, instanceRole: input.role ?? "user" } satisfies Principal,
    };
}

describe("user management, multi-operator governance, and self-service orgs", () => {
    it("enforces role visibility, multi-operator invariants, and single-operator mode", async () => {
        const op1 = await seedUser({
            email: "op1@example.com",
            name: "Operator One",
            role: "operator",
        });
        const bob = await seedUser({ email: "bob@example.com", name: "Bob User", role: "user" });
        const sup = await seedUser({
            email: "sup@example.com",
            name: "Support User",
            role: "support",
        });

        // Support can list users; regular user and API keys cannot.
        const supList = await listUsersPage(testDb.db, sup.principal, { limit: 50 });
        expect(supList.items.map((u) => u.email)).toEqual(
            expect.arrayContaining(["op1@example.com", "bob@example.com", "sup@example.com"]),
        );
        await expect(listUsersPage(testDb.db, bob.principal, { limit: 50 })).rejects.toThrow(
            ServiceError,
        );
        await expect(
            listUsersPage(testDb.db, { ...op1.principal, credentialId: "key-1" }, { limit: 50 }),
        ).rejects.toThrow(ServiceError);

        // Search and role filter work.
        const filtered = await listUsersPage(
            testDb.db,
            op1.principal,
            { limit: 50 },
            { q: "sup", role: "support" },
        );
        expect(filtered.items.map((u) => u.email)).toEqual(["sup@example.com"]);

        // Cannot self-demote.
        await expect(
            changeUserRole(testDb.db, op1.principal, op1.id, { role: "user" }),
        ).rejects.toMatchObject({ code: "conflict" });

        // Single-operator mode blocks promoting a second operator.
        await expect(
            changeUserRole(
                testDb.db,
                op1.principal,
                bob.id,
                { role: "operator" },
                { singleOperatorMode: true },
            ),
        ).rejects.toMatchObject({ code: "conflict" });

        // Multi-operator mode allows promoting bob, and then bob can demote op1 (since bob remains active).
        const promoted = await changeUserRole(testDb.db, op1.principal, bob.id, {
            role: "operator",
        });
        expect(promoted.role).toBe("operator");

        const bobOp: Principal = { userId: bob.id, instanceRole: "operator" };
        const demoted = await changeUserRole(testDb.db, bobOp, op1.id, { role: "support" });
        expect(demoted.role).toBe("support");

        // Restore op1 to operator and demote bob back to user so later tests start cleanly.
        await changeUserRole(testDb.db, bobOp, op1.id, { role: "operator" });
        await changeUserRole(testDb.db, op1.principal, bob.id, { role: "user" });
    });

    it("disables/re-enables accounts, rejects disabled API keys, and guards deletion", async () => {
        const op = await seedUser({
            email: "op-lifecycle@example.com",
            name: "Op Lifecycle",
            role: "operator",
        });
        const cleanUser = await seedUser({
            email: "clean-del@example.com",
            name: "Clean Delete",
            role: "user",
        });
        const busyUser = await seedUser({
            email: "busy-user@example.com",
            name: "Busy User",
            role: "user",
            emailVerified: true,
        });

        // Self-service org creation requires flag + verified email.
        await expect(
            createOrganization(
                testDb.db,
                busyUser.principal,
                { name: "Self Org", slug: "self-org-fail" },
                { selfServiceOrgs: false },
            ),
        ).rejects.toMatchObject({ code: "forbidden" });

        const org = await createOrganization(
            testDb.db,
            busyUser.principal,
            { name: "Self Org", slug: "self-org-ok" },
            { selfServiceOrgs: true },
        );
        expect(org.slug).toBe("self-org-ok");

        // Create a project + API key owned by busyUser.
        await createProject(testDb.db, busyUser.principal, org.id, {
            name: "P1",
            slug: "p1",
        });
        const sessionId = randomUUID();
        await testDb.db
            .insertInto("session")
            .values({
                id: sessionId,
                userId: busyUser.id,
                createdAt: new Date(),
                updatedAt: new Date(),
                expiresAt: new Date(Date.now() + 3600_000),
                token: `tok-${sessionId}`,
            } as never)
            .execute();
        const issued = await createApiKey(
            testDb.db,
            busyUser.principal,
            org.id,
            {
                name: "ci-key",
                scopes: ["project:read"],
                expiresInDays: 7,
            },
            sessionId,
        );
        expect(await authenticateApiKey(testDb.db, issued.secret)).not.toBeNull();

        // Sole owner cannot be deleted.
        await expect(deleteUser(testDb.db, op.principal, busyUser.id)).rejects.toMatchObject({
            code: "conflict",
        });

        // Disabling revokes keys and blocks authenticateApiKey.
        const disabled = await disableUser(testDb.db, op.principal, busyUser.id);
        expect(disabled.revokedKeys).toBe(1);
        expect(await authenticateApiKey(testDb.db, issued.secret)).toBeNull();

        // Re-enabling succeeds; previously revoked key stays revoked.
        const enabled = await enableUser(testDb.db, op.principal, busyUser.id);
        expect(enabled.disabledAt).toBeNull();
        expect(await authenticateApiKey(testDb.db, issued.secret)).toBeNull();

        // Clean user with no org sole-ownership or provenance can be hard-deleted.
        await deleteUser(testDb.db, op.principal, cleanUser.id);
        const remaining = await testDb.db
            .selectFrom("user")
            .select("id")
            .where("id", "=", cleanUser.id)
            .executeTakeFirst();
        expect(remaining).toBeUndefined();
    });
});
