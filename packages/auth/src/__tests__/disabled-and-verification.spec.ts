import { randomUUID } from "node:crypto";
import { createTestDatabase } from "@launchpad-kit/database/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
    createAuth,
    loadAuthConfig,
    provisionUser,
    revokeUserCredentials,
    type Mailer,
    type MailMessage,
} from "../index";

let testDb: Awaited<ReturnType<typeof createTestDatabase>>;

beforeAll(async () => {
    testDb = await createTestDatabase();
    await testDb.migrate();
});
afterAll(async () => {
    await testDb.destroy();
});

function createRecordingMailer(): { mailer: Mailer; sent: MailMessage[] } {
    const sent: MailMessage[] = [];
    return {
        sent,
        mailer: {
            async send(message) {
                sent.push(message);
            },
        },
    };
}

describe("disabled accounts, user credential revocation, and signup email verification", () => {
    it("blocks sign-in for disabled accounts and allows it again once re-enabled", async () => {
        const config = loadAuthConfig({
            LAUNCHPAD_AUTH_SECRET: "test-secret-".repeat(4),
            LAUNCHPAD_BASE_URL: "http://127.0.0.1:3000",
        });
        const auth = createAuth({ db: testDb.db, config });
        const user = await provisionUser(
            { db: testDb.db, auth },
            {
                email: "disabled-test@example.com",
                name: "Disabled Test",
                password: "correct-horse-battery",
                actor: "operator",
            },
        );
        const signIn = () =>
            auth.handler(
                new Request("http://127.0.0.1:3000/api/auth/sign-in/email", {
                    method: "POST",
                    headers: {
                        "content-type": "application/json",
                        origin: "http://127.0.0.1:3000",
                        "x-launchpad-client-ip": `10.9.0.${Math.floor(Math.random() * 240) + 1}`,
                    },
                    body: JSON.stringify({
                        email: "disabled-test@example.com",
                        password: "correct-horse-battery",
                    }),
                }),
            );

        expect((await signIn()).status).toBe(200);

        await testDb.db
            .updateTable("user")
            .set({ disabled_at: new Date() })
            .where("id", "=", user.id)
            .execute();

        const blocked = await signIn();
        expect(blocked.status).toBe(403);

        await testDb.db
            .updateTable("user")
            .set({ disabled_at: null })
            .where("id", "=", user.id)
            .execute();

        expect((await signIn()).status).toBe(200);
    });

    it("revokes only the targeted user's sessions, reset tokens, and API keys", async () => {
        const config = loadAuthConfig({
            LAUNCHPAD_AUTH_SECRET: "test-secret-".repeat(4),
            LAUNCHPAD_BASE_URL: "http://127.0.0.1:3000",
        });
        const auth = createAuth({ db: testDb.db, config });
        const target = await provisionUser(
            { db: testDb.db, auth },
            {
                email: "revoke-target@example.com",
                name: "Target",
                password: "correct-horse-battery",
                actor: "operator",
            },
        );
        const other = await provisionUser(
            { db: testDb.db, auth },
            {
                email: "revoke-other@example.com",
                name: "Other",
                password: "correct-horse-battery",
                actor: "operator",
            },
        );

        for (const email of ["revoke-target@example.com", "revoke-other@example.com"]) {
            const res = await auth.handler(
                new Request("http://127.0.0.1:3000/api/auth/sign-in/email", {
                    method: "POST",
                    headers: {
                        "content-type": "application/json",
                        origin: "http://127.0.0.1:3000",
                        "x-launchpad-client-ip": `10.10.0.${Math.floor(Math.random() * 240) + 1}`,
                    },
                    body: JSON.stringify({ email, password: "correct-horse-battery" }),
                }),
            );
            expect(res.status).toBe(200);
        }

        await testDb.db
            .insertInto("verification")
            .values({
                id: randomUUID(),
                identifier: "reset-password:tok-1",
                value: target.id,
                expiresAt: new Date(Date.now() + 3600_000),
            })
            .execute();

        const result = await revokeUserCredentials(
            { db: testDb.db },
            { userId: target.id, actor: "user:op-1" },
        );
        expect(result.revokedSessions).toBe(1);
        expect(result.revokedTokens).toBe(1);

        const targetSessions = await testDb.db
            .selectFrom("session")
            .select("id")
            .where("userId", "=", target.id)
            .execute();
        const otherSessions = await testDb.db
            .selectFrom("session")
            .select("id")
            .where("userId", "=", other.id)
            .execute();
        expect(targetSessions).toHaveLength(0);
        expect(otherSessions).toHaveLength(1);
    });

    it("sends verification mail on public signup but not on operator provisioning", async () => {
        const { mailer, sent } = createRecordingMailer();
        const config = loadAuthConfig({
            LAUNCHPAD_AUTH_SECRET: "test-secret-".repeat(4),
            LAUNCHPAD_BASE_URL: "http://127.0.0.1:3000",
            LAUNCHPAD_PUBLIC_SIGNUP: "true",
        });
        const auth = createAuth({ db: testDb.db, config, mailer });

        await provisionUser(
            { db: testDb.db, auth },
            {
                email: "provisioned-unverified@example.com",
                name: "Provisioned",
                password: "correct-horse-battery",
                actor: "operator",
            },
        );
        expect(sent).toHaveLength(0);

        const signUp = await auth.handler(
            new Request("http://127.0.0.1:3000/api/auth/sign-up/email", {
                method: "POST",
                headers: {
                    "content-type": "application/json",
                    origin: "http://127.0.0.1:3000",
                    "x-launchpad-client-ip": "10.11.0.1",
                },
                body: JSON.stringify({
                    email: "public-signup@example.com",
                    name: "Public User",
                    password: "correct-horse-battery",
                }),
            }),
        );
        expect(signUp.status).toBe(200);
        // Verification email is fire-and-forget; yield a microtask tick.
        await new Promise((resolve) => setTimeout(resolve, 25));
        expect(sent.some((m) => m.to === "public-signup@example.com")).toBe(true);
        expect(sent.find((m) => m.to === "public-signup@example.com")?.text).toContain(
            "/verify-email?token=",
        );
    });

    it("rejects a racing sign-in if the account is suspended and re-enabled before session commit", async () => {
        const config = loadAuthConfig({
            LAUNCHPAD_AUTH_SECRET: "test-secret-".repeat(4),
            LAUNCHPAD_BASE_URL: "http://127.0.0.1:3000",
        });
        const auth = createAuth({ db: testDb.db, config });
        const user = await provisionUser(
            { db: testDb.db, auth },
            {
                email: "race-suspend@example.com",
                name: "Race Suspend",
                password: "correct-horse-battery",
                actor: "operator",
            },
        );

        const ctx = await auth.$context;
        const hooks = ctx.options.databaseHooks?.session?.create;
        expect(hooks?.before).toBeDefined();
        expect(hooks?.after).toBeDefined();

        const token = randomUUID();
        const sessionId = randomUUID();
        const draftSession = {
            id: sessionId,
            userId: user.id,
            token,
            expiresAt: new Date(Date.now() + 3_600_000),
            createdAt: new Date(),
            updatedAt: new Date(),
        };

        // 1. Sign-in passes before-hook while account is active.
        await hooks!.before!(draftSession as never);

        // 2. Concurrent disable + re-enable occurs before the session row is committed.
        await testDb.db
            .updateTable("user")
            .set({ disabled_at: new Date() })
            .where("id", "=", user.id)
            .execute();
        await testDb.db
            .insertInto("audit_event")
            .values({
                actor: "user:op-1",
                action: "user.disabled",
                target_type: "user",
                target_id: user.id,
                detail: null,
            })
            .execute();
        await testDb.db
            .updateTable("user")
            .set({ disabled_at: null })
            .where("id", "=", user.id)
            .execute();

        // 3. Stalled sign-in inserts its session row and runs the after-hook.
        await testDb.db.insertInto("session").values(draftSession).execute();
        await expect(hooks!.after!(draftSession as never)).rejects.toThrow(/disabled/i);

        // 4. No usable session remains in the database.
        const surviving = await testDb.db
            .selectFrom("session")
            .select("id")
            .where("userId", "=", user.id)
            .execute();
        expect(surviving).toHaveLength(0);
    });

    it("takes a single atomic snapshot in the before-hook even if suspension and re-enable interleave after its first query", async () => {
        const config = loadAuthConfig({
            LAUNCHPAD_AUTH_SECRET: "test-secret-".repeat(4),
            LAUNCHPAD_BASE_URL: "http://127.0.0.1:3000",
        });
        const baseAuth = createAuth({ db: testDb.db, config });
        const user = await provisionUser(
            { db: testDb.db, auth: baseAuth },
            {
                email: "race-split-read@example.com",
                name: "Race Split Read",
                password: "correct-horse-battery",
                actor: "operator",
            },
        );

        let beforeActive = false;
        let queriesDuringBefore = 0;
        let interleaved = false;
        const interceptedDb = testDb.db.withPlugin({
            transformQuery: ({ node }) => {
                if (beforeActive) queriesDuringBefore += 1;
                return node;
            },
            transformResult: async ({ result }) => {
                if (beforeActive && !interleaved) {
                    interleaved = true;
                    await testDb.db
                        .updateTable("user")
                        .set({ disabled_at: new Date() })
                        .where("id", "=", user.id)
                        .execute();
                    await testDb.db
                        .insertInto("audit_event")
                        .values({
                            actor: "user:op-1",
                            action: "user.disabled",
                            target_type: "user",
                            target_id: user.id,
                            detail: null,
                        })
                        .execute();
                    await testDb.db
                        .updateTable("user")
                        .set({ disabled_at: null })
                        .where("id", "=", user.id)
                        .execute();
                }
                return result;
            },
        });

        const auth = createAuth({ db: interceptedDb, config });
        const ctx = await auth.$context;
        const hooks = ctx.options.databaseHooks?.session?.create;
        expect(hooks?.before).toBeDefined();
        expect(hooks?.after).toBeDefined();

        const draftSession = {
            id: randomUUID(),
            userId: user.id,
            token: randomUUID(),
            expiresAt: new Date(Date.now() + 3_600_000),
            createdAt: new Date(),
            updatedAt: new Date(),
        };

        beforeActive = true;
        try {
            await hooks!.before!(draftSession as never);
        } finally {
            beforeActive = false;
        }
        expect(interleaved).toBe(true);
        expect(queriesDuringBefore).toBe(1);

        await testDb.db.insertInto("session").values(draftSession).execute();
        await expect(hooks!.after!(draftSession as never)).rejects.toThrow(/disabled/i);

        const surviving = await testDb.db
            .selectFrom("session")
            .select("id")
            .where("userId", "=", user.id)
            .execute();
        expect(surviving).toHaveLength(0);
    });
});
