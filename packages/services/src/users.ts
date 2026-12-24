import {
    changeUserRoleSchema,
    provisionUserSchema,
    resetUserPasswordSchema,
    type ProvisionedUser,
    type ResetUserPasswordResult,
    type RevokeUserCredentialsResult,
    type UserDisableResult,
    type UserEnableResult,
    type UserStatusFilter,
    type UserSummary,
} from "@launchpad-kit/contracts";
import type { Database } from "@launchpad-kit/database";
import { type Kysely, sql } from "kysely";
import { canInstance, type InstanceRole, type Principal } from "./authorization";
import { isForeignKeyViolation, isUniqueViolation, ServiceError } from "./errors";
import { parseInput, recordAudit } from "./organizations";
import { pageRows, type Page, type PageRequest, type PageSpec } from "./pagination";

type Db = Kysely<Database>;

// Matches OPERATOR_ROLE_LOCK_KEY in packages/auth/src/setup.ts so first-operator
// bootstrap and runtime operator role/lifecycle changes serialize on one lock.
export const OPERATOR_ROLE_LOCK_KEY = 7_201_411_001;

const usersSpec: PageSpec = {
    route: "users",
    organizationId: "",
    keys: [
        { ref: "user.email", type: "text" },
        { ref: "user.id", type: "text" },
    ],
};

function requireInstanceAction(
    principal: Principal,
    action: "instance:users:read" | "instance:users:manage",
): void {
    if (principal.credentialId || !canInstance(principal.instanceRole, action)) {
        throw new ServiceError(
            "forbidden",
            action === "instance:users:manage"
                ? "Operator role is required."
                : "Operator or support role is required.",
        );
    }
}

function escapeLike(value: string): string {
    return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export interface ListUsersFilters {
    q?: string;
    status?: UserStatusFilter;
    role?: InstanceRole | "all";
}

export async function listUsersPage(
    db: Db,
    principal: Principal,
    page: PageRequest,
    filters: ListUsersFilters = {},
): Promise<Page<UserSummary>> {
    requireInstanceAction(principal, "instance:users:read");

    let query = db
        .selectFrom("user")
        .select([
            "user.id",
            "user.email",
            "user.name",
            "user.role",
            "user.emailVerified",
            "user.disabled_at",
            "user.createdAt",
        ]);

    const trimmed = filters.q?.trim();
    if (trimmed) {
        const pattern = `%${escapeLike(trimmed.toLowerCase())}%`;
        query = query.where((eb) =>
            eb.or([
                sql<boolean>`lower("user"."email") like ${pattern} escape '\\'`,
                sql<boolean>`lower("user"."name") like ${pattern} escape '\\'`,
            ]),
        );
    }
    if (filters.status === "active") {
        query = query.where("user.disabled_at", "is", null);
    } else if (filters.status === "disabled") {
        query = query.where("user.disabled_at", "is not", null);
    }
    if (filters.role && filters.role !== "all") {
        query = query.where("user.role", "=", filters.role);
    }

    const result = await pageRows(query, usersSpec, page);
    const ids = result.items.map((row) => row.id);
    const sessionCounts = new Map<string, number>();
    const orgCounts = new Map<string, number>();

    if (ids.length > 0) {
        const [sessions, members] = await Promise.all([
            db
                .selectFrom("session")
                .select(["userId", sql<string>`count(*)::text`.as("count")])
                .where("userId", "in", ids)
                .where("expiresAt", ">", sql<Date>`now()`)
                .groupBy("userId")
                .execute(),
            db
                .selectFrom("member")
                .select(["userId", sql<string>`count(*)::text`.as("count")])
                .where("userId", "in", ids)
                .groupBy("userId")
                .execute(),
        ]);
        for (const row of sessions) {
            sessionCounts.set(row.userId, Number(row.count));
        }
        for (const row of members) {
            orgCounts.set(row.userId, Number(row.count));
        }
    }

    return {
        items: result.items.map((row) => ({
            id: row.id,
            email: row.email,
            name: row.name,
            role: row.role,
            emailVerified: row.emailVerified,
            disabledAt: row.disabled_at ? new Date(row.disabled_at).toISOString() : null,
            createdAt: new Date(row.createdAt).toISOString(),
            activeSessionCount: sessionCounts.get(row.id) ?? 0,
            organizationCount: orgCounts.get(row.id) ?? 0,
        })),
        next: result.next,
    };
}

export async function provisionUserAccount(
    db: Db,
    principal: Principal,
    input: unknown,
    deps: { hashPassword: (password: string) => Promise<string> },
): Promise<ProvisionedUser> {
    requireInstanceAction(principal, "instance:users:manage");
    const data = parseInput(provisionUserSchema, input);
    const passwordHash = await deps.hashPassword(data.password);
    const now = new Date();
    const userId = crypto.randomUUID();
    const accountId = crypto.randomUUID();

    try {
        return await db.transaction().execute(async (trx) => {
            await trx
                .insertInto("user")
                .values({
                    id: userId,
                    email: data.email,
                    name: data.name,
                    role: "user",
                    emailVerified: false,
                    createdAt: now,
                    updatedAt: now,
                })
                .execute();
            await trx
                .insertInto("account")
                .values({
                    id: accountId,
                    accountId: userId,
                    providerId: "credential",
                    userId,
                    password: passwordHash,
                    createdAt: now,
                    updatedAt: now,
                })
                .execute();
            await recordAudit(trx, {
                actor: principal,
                action: "user.provisioned",
                targetType: "user",
                targetId: userId,
                detail: JSON.stringify({ email: data.email }),
            });
            return {
                id: userId,
                email: data.email,
                name: data.name,
                role: "user" as const,
            };
        });
    } catch (error) {
        if (isUniqueViolation(error)) {
            throw new ServiceError("conflict", "A user with that email already exists.");
        }
        throw error;
    }
}

export async function resetUserPassword(
    db: Db,
    principal: Principal,
    userId: string,
    input: unknown,
    deps: { hashPassword: (password: string) => Promise<string> },
): Promise<ResetUserPasswordResult> {
    requireInstanceAction(principal, "instance:users:manage");
    const data = parseInput(resetUserPasswordSchema, input);
    const passwordHash = await deps.hashPassword(data.password);

    return db.transaction().execute(async (trx) => {
        const target = await trx
            .selectFrom("user")
            .select(["id", "email"])
            .where("id", "=", userId)
            .forUpdate()
            .executeTakeFirst();
        if (!target) {
            throw new ServiceError("not-found", "User not found.");
        }

        const now = new Date();
        const updated = await trx
            .updateTable("account")
            .set({ password: passwordHash, updatedAt: now })
            .where("userId", "=", target.id)
            .where("providerId", "=", "credential")
            .executeTakeFirst();
        if (Number(updated.numUpdatedRows) === 0) {
            await trx
                .insertInto("account")
                .values({
                    id: crypto.randomUUID(),
                    accountId: target.id,
                    providerId: "credential",
                    userId: target.id,
                    password: passwordHash,
                    createdAt: now,
                    updatedAt: now,
                })
                .execute();
        }

        const sessions = await trx
            .deleteFrom("session")
            .where("userId", "=", target.id)
            .executeTakeFirst();
        const keys = await trx
            .updateTable("api_key")
            .set({ revoked_at: now })
            .where("created_by", "=", target.id)
            .where("revoked_at", "is", null)
            .executeTakeFirst();
        await trx
            .deleteFrom("verification")
            .where("identifier", "like", "reset-password:%")
            .where("value", "=", target.id)
            .execute();

        const revokedSessions = Number(sessions.numDeletedRows);
        const revokedKeys = Number(keys.numUpdatedRows);
        await recordAudit(trx, {
            actor: principal,
            action: "user.password_reset",
            targetType: "user",
            targetId: target.id,
            detail: JSON.stringify({ revokedSessions, revokedKeys }),
        });
        return {
            id: target.id,
            email: target.email,
            revokedSessions,
            revokedKeys,
        };
    });
}

export async function revokeUserSessionsAndKeys(
    db: Db,
    principal: Principal,
    userId: string,
): Promise<RevokeUserCredentialsResult> {
    requireInstanceAction(principal, "instance:users:manage");
    if (userId === principal.userId) {
        throw new ServiceError(
            "conflict",
            "You cannot revoke your own sessions from user management; sign out instead.",
        );
    }

    return db.transaction().execute(async (trx) => {
        const target = await trx
            .selectFrom("user")
            .select(["id"])
            .where("id", "=", userId)
            .forUpdate()
            .executeTakeFirst();
        if (!target) {
            throw new ServiceError("not-found", "User not found.");
        }

        const now = new Date();
        const sessions = await trx
            .deleteFrom("session")
            .where("userId", "=", target.id)
            .executeTakeFirst();
        const keys = await trx
            .updateTable("api_key")
            .set({ revoked_at: now })
            .where("created_by", "=", target.id)
            .where("revoked_at", "is", null)
            .executeTakeFirst();
        const tokens = await trx
            .deleteFrom("verification")
            .where("identifier", "like", "reset-password:%")
            .where("value", "=", target.id)
            .executeTakeFirst();

        const revokedSessions = Number(sessions.numDeletedRows);
        const revokedKeys = Number(keys.numUpdatedRows);
        const revokedTokens = Number(tokens.numDeletedRows);
        await recordAudit(trx, {
            actor: principal,
            action: "user.sessions_revoked",
            targetType: "user",
            targetId: target.id,
            detail: JSON.stringify({ revokedSessions, revokedKeys, revokedTokens }),
        });
        return {
            revokedSessions,
            revokedKeys,
            revokedTokens,
        };
    });
}

async function countActiveOperators(trx: Db): Promise<number> {
    const row = await trx
        .selectFrom("user")
        .select(sql<string>`count(*)::text`.as("count"))
        .where("role", "=", "operator")
        .where("disabled_at", "is", null)
        .executeTakeFirst();
    return Number(row?.count ?? 0);
}

export async function changeUserRole(
    db: Db,
    principal: Principal,
    userId: string,
    input: unknown,
    options?: { singleOperatorMode?: boolean },
): Promise<{ id: string; email: string; role: InstanceRole }> {
    requireInstanceAction(principal, "instance:users:manage");
    const data = parseInput(changeUserRoleSchema, input);

    if (userId === principal.userId) {
        throw new ServiceError("conflict", "You cannot change your own instance role.");
    }

    return db.transaction().execute(async (trx) => {
        await sql`select pg_advisory_xact_lock(${OPERATOR_ROLE_LOCK_KEY})`.execute(trx);
        const target = await trx
            .selectFrom("user")
            .select(["id", "email", "role", "disabled_at"])
            .where("id", "=", userId)
            .forUpdate()
            .executeTakeFirst();
        if (!target) {
            throw new ServiceError("not-found", "User not found.");
        }
        if (target.role === data.role) {
            return { id: target.id, email: target.email, role: target.role };
        }
        if (target.role === "operator" && target.disabled_at === null) {
            const activeOperators = await countActiveOperators(trx);
            if (activeOperators <= 1) {
                throw new ServiceError("conflict", "At least one active operator must remain.");
            }
        }
        if (data.role === "operator" && options?.singleOperatorMode) {
            const activeOperators = await countActiveOperators(trx);
            if (activeOperators >= 1 && target.disabled_at === null) {
                throw new ServiceError(
                    "conflict",
                    "Single-operator mode is enabled; only one active operator is allowed.",
                );
            }
        }

        await trx
            .updateTable("user")
            .set({ role: data.role, updatedAt: new Date() })
            .where("id", "=", target.id)
            .execute();
        await recordAudit(trx, {
            actor: principal,
            action: "user.role_changed",
            targetType: "user",
            targetId: target.id,
            detail: JSON.stringify({ from: target.role, to: data.role }),
        });
        return { id: target.id, email: target.email, role: data.role };
    });
}

export async function disableUser(
    db: Db,
    principal: Principal,
    userId: string,
): Promise<UserDisableResult> {
    requireInstanceAction(principal, "instance:users:manage");

    if (userId === principal.userId) {
        throw new ServiceError("conflict", "You cannot disable your own account.");
    }

    return db.transaction().execute(async (trx) => {
        await sql`select pg_advisory_xact_lock(${OPERATOR_ROLE_LOCK_KEY})`.execute(trx);
        const target = await trx
            .selectFrom("user")
            .select(["id", "role", "disabled_at"])
            .where("id", "=", userId)
            .forUpdate()
            .executeTakeFirst();
        if (!target) {
            throw new ServiceError("not-found", "User not found.");
        }
        if (target.disabled_at !== null) {
            throw new ServiceError("conflict", "User is already disabled.");
        }
        if (target.role === "operator") {
            const activeOperators = await countActiveOperators(trx);
            if (activeOperators <= 1) {
                throw new ServiceError("conflict", "At least one active operator must remain.");
            }
        }

        const now = new Date();
        await trx
            .updateTable("user")
            .set({ disabled_at: now, updatedAt: now })
            .where("id", "=", target.id)
            .execute();
        await trx
            .deleteFrom("verification")
            .where("identifier", "like", "reset-password:%")
            .where("value", "=", target.id)
            .execute();
        const sessions = await trx
            .deleteFrom("session")
            .where("userId", "=", target.id)
            .executeTakeFirst();
        const keys = await trx
            .updateTable("api_key")
            .set({ revoked_at: now })
            .where("created_by", "=", target.id)
            .where("revoked_at", "is", null)
            .executeTakeFirst();

        const revokedSessions = Number(sessions.numDeletedRows);
        const revokedKeys = Number(keys.numUpdatedRows);
        await recordAudit(trx, {
            actor: principal,
            action: "user.disabled",
            targetType: "user",
            targetId: target.id,
            detail: JSON.stringify({ revokedSessions, revokedKeys }),
        });
        return {
            id: target.id,
            disabledAt: now.toISOString(),
            revokedSessions,
            revokedKeys,
        };
    });
}

export async function enableUser(
    db: Db,
    principal: Principal,
    userId: string,
    options?: { singleOperatorMode?: boolean },
): Promise<UserEnableResult> {
    requireInstanceAction(principal, "instance:users:manage");

    return db.transaction().execute(async (trx) => {
        await sql`select pg_advisory_xact_lock(${OPERATOR_ROLE_LOCK_KEY})`.execute(trx);
        const target = await trx
            .selectFrom("user")
            .select(["id", "role", "disabled_at"])
            .where("id", "=", userId)
            .forUpdate()
            .executeTakeFirst();
        if (!target) {
            throw new ServiceError("not-found", "User not found.");
        }
        if (target.disabled_at === null) {
            throw new ServiceError("conflict", "User is already active.");
        }
        if (target.role === "operator" && options?.singleOperatorMode) {
            const activeOperators = await countActiveOperators(trx);
            if (activeOperators >= 1) {
                throw new ServiceError(
                    "conflict",
                    "Single-operator mode is enabled; demote this account or disable single-operator mode before re-enabling.",
                );
            }
        }

        await trx.deleteFrom("session").where("userId", "=", target.id).execute();
        await trx
            .updateTable("user")
            .set({ disabled_at: null, updatedAt: new Date() })
            .where("id", "=", target.id)
            .execute();
        await recordAudit(trx, {
            actor: principal,
            action: "user.enabled",
            targetType: "user",
            targetId: target.id,
        });
        return { id: target.id, disabledAt: null };
    });
}

export async function deleteUser(db: Db, principal: Principal, userId: string): Promise<void> {
    requireInstanceAction(principal, "instance:users:manage");

    if (userId === principal.userId) {
        throw new ServiceError("conflict", "You cannot delete your own account.");
    }

    try {
        await db.transaction().execute(async (trx) => {
            await sql`select pg_advisory_xact_lock(${OPERATOR_ROLE_LOCK_KEY})`.execute(trx);
            const target = await trx
                .selectFrom("user")
                .select(["id", "email", "role", "disabled_at"])
                .where("id", "=", userId)
                .forUpdate()
                .executeTakeFirst();
            if (!target) {
                throw new ServiceError("not-found", "User not found.");
            }
            if (target.role === "operator" && target.disabled_at === null) {
                const activeOperators = await countActiveOperators(trx);
                if (activeOperators <= 1) {
                    throw new ServiceError("conflict", "At least one active operator must remain.");
                }
            }

            const ownedOrgs = await trx
                .selectFrom("member")
                .select("organizationId")
                .where("userId", "=", target.id)
                .where("role", "=", "owner")
                .orderBy("organizationId")
                .execute();
            if (ownedOrgs.length > 0) {
                const lockedMembers = await trx
                    .selectFrom("member")
                    .select(["id", "organizationId", "userId", "role"])
                    .where(
                        "organizationId",
                        "in",
                        ownedOrgs.map((o) => o.organizationId),
                    )
                    .orderBy("organizationId")
                    .orderBy("id")
                    .forUpdate()
                    .execute();
                const ownerCounts = new Map<string, number>();
                for (const m of lockedMembers) {
                    if (m.role === "owner") {
                        ownerCounts.set(
                            m.organizationId,
                            (ownerCounts.get(m.organizationId) ?? 0) + 1,
                        );
                    }
                }
                const isSoleOwner = lockedMembers.some(
                    (m) =>
                        m.userId === target.id &&
                        m.role === "owner" &&
                        (ownerCounts.get(m.organizationId) ?? 0) <= 1,
                );
                if (isSoleOwner) {
                    throw new ServiceError(
                        "conflict",
                        "Cannot delete a user who is the sole owner of an organization. Transfer ownership first.",
                    );
                }
            }

            await trx.deleteFrom("verification").where("value", "=", target.id).execute();
            await trx.deleteFrom("session").where("userId", "=", target.id).execute();
            await trx.deleteFrom("user").where("id", "=", target.id).execute();

            await recordAudit(trx, {
                actor: principal,
                action: "user.deleted",
                targetType: "user",
                targetId: target.id,
                detail: JSON.stringify({ email: target.email }),
            });
        });
    } catch (error) {
        if (isForeignKeyViolation(error)) {
            throw new ServiceError(
                "conflict",
                "This user has historical records (projects, apps, deployments, keys, or settings) and cannot be deleted. Disable the account instead.",
            );
        }
        throw error;
    }
}
