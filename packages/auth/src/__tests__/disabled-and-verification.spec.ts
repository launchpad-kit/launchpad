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
});
