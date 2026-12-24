import type { Auth } from "@launchpad-kit/auth";
import type { Database } from "@launchpad-kit/database";
import { type Kysely, sql } from "kysely";

const SESSION_COOKIE_NAME = "launchpad_mock_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const encoder = new TextEncoder();

async function sha256Hex(value: string): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
        "",
    );
}

function randomToken(): string {
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function hashMockPassword(password: string): Promise<string> {
    const salt = randomToken().slice(0, 16);
    const hash = await sha256Hex(`${salt}:${password}`);
    return `mock-sha256:${salt}:${hash}`;
}

async function verifyMockPassword(password: string, stored: string | null): Promise<boolean> {
    if (!stored) return false;
    const parts = stored.split(":");
    if (parts.length !== 3 || parts[0] !== "mock-sha256") return false;
    const expected = await sha256Hex(`${parts[1]}:${password}`);
    return expected === parts[2];
}

function parseSessionCookie(cookieHeader: string | null): string | null {
    if (!cookieHeader) return null;
    for (const part of cookieHeader.split(";")) {
        const [rawKey, ...rest] = part.trim().split("=");
        if (rawKey === SESSION_COOKIE_NAME) {
            return decodeURIComponent(rest.join("="));
        }
    }
    return null;
}

export interface MockAuthSession {
    user: {
        id: string;
        email: string;
        name: string;
        role: "user" | "support" | "operator";
        emailVerified: boolean;
        disabledAt: Date | null;
        image: string | null;
        createdAt: Date;
        updatedAt: Date;
    };
    session: {
        id: string;
        userId: string;
        token: string;
        expiresAt: Date;
        createdAt: Date;
        updatedAt: Date;
    };
}

export interface MockAuthController {
    auth: Auth;
    getActiveToken(): string | null;
    setActiveToken(token: string | null): void;
    createSessionForUser(userId: string): Promise<{ id: string; token: string }>;
    hashPassword(password: string): Promise<string>;
}

export function createMockAuth(db: Kysely<Database>): MockAuthController {
    let activeToken: string | null = null;

    async function createSessionForUser(userId: string) {
        const id = crypto.randomUUID();
        const token = randomToken();
        const now = new Date();
        const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
        await sql`
            insert into "session" ("id", "expiresAt", "token", "createdAt", "updatedAt", "userId")
            values (${id}, ${expiresAt}, ${token}, ${now}, ${now}, ${userId})
        `.execute(db);
        return { id, token };
    }

    async function loadSessionByToken(token: string | null): Promise<MockAuthSession | null> {
        if (!token) return null;
        const result = await sql<{
            sessionId: string;
            userId: string;
            token: string;
            expiresAt: Date;
            sessionCreatedAt: Date;
            sessionUpdatedAt: Date;
            email: string;
            name: string;
            role: "user" | "support" | "operator";
            emailVerified: boolean;
            disabledAt: Date | null;
            image: string | null;
            userCreatedAt: Date;
            userUpdatedAt: Date;
        }>`
            select
                s."id" as "sessionId",
                s."userId" as "userId",
                s."token" as "token",
                s."expiresAt" as "expiresAt",
                s."createdAt" as "sessionCreatedAt",
                s."updatedAt" as "sessionUpdatedAt",
                u."email" as "email",
                u."name" as "name",
                u."role" as "role",
                u."emailVerified" as "emailVerified",
                u.disabled_at as "disabledAt",
                u."image" as "image",
                u."createdAt" as "userCreatedAt",
                u."updatedAt" as "userUpdatedAt"
            from public.session s
            inner join public."user" u on u."id" = s."userId"
            where s."token" = ${token} and s."expiresAt" > now() and u.disabled_at is null
            limit 1
        `.execute(db);
        const row = result.rows[0];
        if (!row) return null;
        return {
            user: {
                id: row.userId,
                email: row.email,
                name: row.name,
                role:
                    row.role === "operator"
                        ? "operator"
                        : row.role === "support"
                          ? "support"
                          : "user",
                emailVerified: row.emailVerified,
                disabledAt: row.disabledAt ? new Date(row.disabledAt) : null,
                image: row.image,
                createdAt: new Date(row.userCreatedAt),
                updatedAt: new Date(row.userUpdatedAt),
            },
            session: {
                id: row.sessionId,
                userId: row.userId,
                token: row.token,
                expiresAt: new Date(row.expiresAt),
                createdAt: new Date(row.sessionCreatedAt),
                updatedAt: new Date(row.sessionUpdatedAt),
            },
        };
    }

    async function getSession(options: { headers: Headers; returnHeaders?: boolean }) {
        const cookieToken = parseSessionCookie(options.headers.get("cookie"));
        const token = cookieToken ?? activeToken;
        const response = await loadSessionByToken(token);
        if (options.returnHeaders) {
            return { response, headers: new Headers() };
        }
        return response;
    }

    async function handler(request: Request): Promise<Response> {
        const url = new URL(request.url, "http://mock.launchpad.local");
        const pathname = url.pathname.replace(/\/+$/, "");

        if (request.method === "GET" && pathname === "/api/auth/get-session") {
            const cookieToken = parseSessionCookie(request.headers.get("cookie"));
            const session = await loadSessionByToken(cookieToken ?? activeToken);
            return Response.json(session, { status: 200 });
        }

        if (request.method === "POST" && pathname === "/api/auth/sign-in/email") {
            const body = (await request.json().catch(() => null)) as {
                email?: unknown;
                password?: unknown;
            } | null;
            if (typeof body?.email !== "string" || typeof body?.password !== "string") {
                return Response.json(
                    { code: "INVALID_INPUT", message: "Email and password must be strings." },
                    { status: 400 },
                );
            }
            const email = body.email.trim().toLowerCase();
            const password = body.password;
            const user = await db
                .selectFrom("user")
                .selectAll()
                .where("email", "=", email)
                .executeTakeFirst();
            if (!user) {
                return Response.json(
                    { code: "INVALID_EMAIL_OR_PASSWORD", message: "Invalid email or password" },
                    { status: 401 },
                );
            }
            const account = await db
                .selectFrom("account")
                .select(["password"])
                .where("userId", "=", user.id)
                .where("providerId", "=", "credential")
                .executeTakeFirst();
            if (!(await verifyMockPassword(password, account?.password ?? null))) {
                return Response.json(
                    { code: "INVALID_EMAIL_OR_PASSWORD", message: "Invalid email or password" },
                    { status: 401 },
                );
            }
            if (user.disabled_at !== null) {
                return Response.json(
                    { code: "ACCOUNT_DISABLED", message: "This account has been disabled." },
                    { status: 403 },
                );
            }
            const { token } = await createSessionForUser(user.id);
            activeToken = token;
            return Response.json(
                {
                    token,
                    user: {
                        id: user.id,
                        email: user.email,
                        name: user.name,
                        role: user.role,
                        emailVerified: user.emailVerified,
                        image: user.image,
                        createdAt: user.createdAt,
                        updatedAt: user.updatedAt,
                    },
                },
                {
                    status: 200,
                    headers: {
                        "set-cookie": `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; SameSite=Lax`,
                    },
                },
            );
        }

        if (request.method === "POST" && pathname === "/api/auth/sign-out") {
            const token = parseSessionCookie(request.headers.get("cookie")) ?? activeToken;
            if (token) {
                await sql`delete from public.session where "token" = ${token}`.execute(db);
            }
            activeToken = null;
            return Response.json(
                { success: true },
                {
                    status: 200,
                    headers: {
                        "set-cookie": `${SESSION_COOKIE_NAME}=; Path=/; Max-Age=0; SameSite=Lax`,
                    },
                },
            );
        }

        if (request.method === "POST" && pathname === "/api/auth/change-password") {
            const token = parseSessionCookie(request.headers.get("cookie")) ?? activeToken;
            const session = await loadSessionByToken(token);
            if (!session) {
                return Response.json(
                    { code: "UNAUTHORIZED", message: "Unauthorized" },
                    { status: 401 },
                );
            }
            const body = (await request.json().catch(() => null)) as {
                currentPassword?: unknown;
                newPassword?: unknown;
                revokeOtherSessions?: unknown;
            } | null;
            if (
                typeof body?.currentPassword !== "string" ||
                typeof body?.newPassword !== "string"
            ) {
                return Response.json(
                    {
                        code: "INVALID_INPUT",
                        message: "Current password and new password must be strings.",
                    },
                    { status: 400 },
                );
            }
            const currentPassword = body.currentPassword;
            const newPassword = body.newPassword;
            if (newPassword.length < 12) {
                return Response.json(
                    {
                        code: "PASSWORD_TOO_SHORT",
                        message: "Password must be at least 12 characters.",
                    },
                    { status: 400 },
                );
            }
            const account = await db
                .selectFrom("account")
                .select(["id", "password"])
                .where("userId", "=", session.user.id)
                .where("providerId", "=", "credential")
                .executeTakeFirst();
            if (!account || !(await verifyMockPassword(currentPassword, account.password))) {
                return Response.json(
                    { code: "INVALID_PASSWORD", message: "Current password is incorrect." },
                    { status: 400 },
                );
            }
            const nextHash = await hashMockPassword(newPassword);
            await db
                .updateTable("account")
                .set({ password: nextHash, updatedAt: new Date() })
                .where("id", "=", account.id)
                .execute();
            if (body?.revokeOtherSessions && token) {
                await sql`delete from public.session where "userId" = ${session.user.id} and "token" <> ${token}`.execute(
                    db,
                );
            }
            return Response.json({ token, user: session.user }, { status: 200 });
        }

        if (request.method === "POST" && pathname === "/api/auth/request-password-reset") {
            return Response.json({ status: true }, { status: 200 });
        }

        if (request.method === "POST" && pathname === "/api/auth/reset-password") {
            return Response.json(
                {
                    code: "INVALID_TOKEN",
                    message: "Password reset tokens are disabled in mock mode.",
                },
                { status: 400 },
            );
        }

        return Response.json({ code: "NOT_FOUND", message: "Not found" }, { status: 404 });
    }

    const auth = {
        api: { getSession },
        handler,
        $context: Promise.resolve({
            password: {
                hash: hashMockPassword,
            },
        }),
    } as unknown as Auth;

    return {
        auth,
        getActiveToken: () => activeToken,
        setActiveToken: (token) => {
            activeToken = token;
        },
        createSessionForUser,
        hashPassword: hashMockPassword,
    };
}

export { SESSION_COOKIE_NAME };
