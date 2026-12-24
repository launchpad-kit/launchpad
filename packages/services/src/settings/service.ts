import {
    settingKeySchema,
    updateSettingSchema,
    type InspectedSetting,
    type SettingsList,
} from "@launchpad-kit/contracts";
import type { Database } from "@launchpad-kit/database";
import { type Kysely, sql } from "kysely";
import { can, canInstance, type Principal } from "../authorization";
import { ServiceError } from "../errors";
import { isUuid } from "../ids";
import { parseInput, recordAudit, requireMembership } from "../organizations";
import { compileSettingValidator, loadSettingMeta } from "./meta";
import { canSetChildPolicy } from "./policy";
import { resolveSettingsList } from "./resolver";
import type { RuntimeSettingsOptions, SettingChildPolicy, SettingScopeRef } from "./types";

type Db = Kysely<Database>;

const visible = (restrictTo: string[] | null | undefined, projectId: string) =>
    !restrictTo || restrictTo.includes(projectId);

function scopeTargetId(scope: SettingScopeRef, key: string): string {
    switch (scope.level) {
        case "global":
            return `global:${key}`;
        case "organization":
            return `organization:${scope.organizationId}:${key}`;
        case "project":
            return `project:${scope.projectId.toLowerCase()}:${key}`;
        case "app":
            return `app:${scope.appId.toLowerCase()}:${key}`;
    }
}

async function authorizeScope(
    db: Db,
    principal: Principal,
    scope: SettingScopeRef,
    mode: "read" | "manage",
    restrictTo?: string[] | null,
): Promise<{ canManage: boolean; organizationId?: string }> {
    if (scope.level === "global") {
        // API keys never carry instance privileges.
        const action = mode === "manage" ? "instance:settings:manage" : "instance:settings:read";
        if (principal.credentialId || !canInstance(principal.instanceRole, action)) {
            throw new ServiceError("forbidden", "Operator role is required.");
        }
        return { canManage: canInstance(principal.instanceRole, "instance:settings:manage") };
    }

    const action = mode === "manage" ? "settings:manage" : "settings:read";
    const role = await requireMembership(db, principal, scope.organizationId, action);

    if (scope.level === "organization") {
        if (restrictTo) {
            throw new ServiceError(
                "forbidden",
                "A project-restricted API key cannot access organization-level settings.",
            );
        }
        return { canManage: can(role, "settings:manage"), organizationId: scope.organizationId };
    }

    if (!isUuid(scope.projectId) || !visible(restrictTo, scope.projectId)) {
        throw new ServiceError(
            "not-found",
            scope.level === "project" ? "Project not found." : "App not found.",
        );
    }

    if (scope.level === "project") {
        const project = await db
            .selectFrom("project")
            .select("id")
            .where("id", "=", scope.projectId)
            .where("organization_id", "=", scope.organizationId)
            .executeTakeFirst();
        if (!project) throw new ServiceError("not-found", "Project not found.");
        return { canManage: can(role, "settings:manage"), organizationId: scope.organizationId };
    }

    if (!isUuid(scope.appId)) {
        throw new ServiceError("not-found", "App not found.");
    }
    const app = await db
        .selectFrom("app")
        .select("id")
        .where("id", "=", scope.appId)
        .where("project_id", "=", scope.projectId)
        .where("organization_id", "=", scope.organizationId)
        .where("state", "<>", "deleted")
        .executeTakeFirst();
    if (!app) throw new ServiceError("not-found", "App not found.");
    return { canManage: can(role, "settings:manage"), organizationId: scope.organizationId };
}

function whereScopeMatch(scope: SettingScopeRef, key: string) {
    return (eb: any) => {
        const conditions = [eb("scope_level", "=", scope.level), eb("key", "=", key)];
        if (scope.level === "global") {
            conditions.push(
                eb("organization_id", "is", null),
                eb("project_id", "is", null),
                eb("app_id", "is", null),
            );
        } else if (scope.level === "organization") {
            conditions.push(
                eb("organization_id", "=", scope.organizationId),
                eb("project_id", "is", null),
                eb("app_id", "is", null),
            );
        } else if (scope.level === "project") {
            conditions.push(
                eb("organization_id", "=", scope.organizationId),
                eb("project_id", "=", scope.projectId),
                eb("app_id", "is", null),
            );
        } else {
            conditions.push(
                eb("organization_id", "=", scope.organizationId),
                eb("project_id", "=", scope.projectId),
                eb("app_id", "=", scope.appId),
            );
        }
        return eb.and(conditions);
    };
}

export async function inspectSettings(
    db: Db,
    principal: Principal,
    scope: SettingScopeRef,
    options: RuntimeSettingsOptions = {},
): Promise<SettingsList> {
    const { canManage } = await authorizeScope(db, principal, scope, "read", options.restrictTo);
    const evaluated = await resolveSettingsList(db, scope, {
        env: options.env,
        policyProviders: options.policyProviders,
        principal,
        canManage: canManage && (options.allowManage ?? true),
    });
    const items = evaluated
        .map((e) => e.inspected)
        .filter((item) => {
            if (!item.meta.allowedScopes.includes(scope.level)) return false;
            if (scope.level !== "global" && !item.visible) return false;
            return true;
        });
    return { scope: scope.level, items };
}

export async function updateSetting(
    db: Db,
    principal: Principal,
    scope: SettingScopeRef,
    rawKey: string,
    input: unknown,
    options: RuntimeSettingsOptions = {},
): Promise<InspectedSetting> {
    const key = parseInput(settingKeySchema, rawKey);
    const patch = parseInput(updateSettingSchema, input);
    const { canManage, organizationId } = await authorizeScope(
        db,
        principal,
        scope,
        "manage",
        options.restrictTo,
    );

    return db.transaction().execute(async (trx) => {
        const metas = await loadSettingMeta(trx, [key]);
        const meta = metas[0];
        if (!meta) {
            throw new ServiceError("not-found", `Setting "${key}" not found.`);
        }
        if (!meta.allowedScopes.includes(scope.level)) {
            throw new ServiceError(
                "invalid",
                `Setting "${key}" cannot be configured at ${scope.level} scope.`,
            );
        }

        const evaluated = await resolveSettingsList(trx, scope, {
            keys: [key],
            env: options.env,
            policyProviders: options.policyProviders,
            principal,
            canManage,
        });
        const current = evaluated[0];
        if (!current) {
            throw new ServiceError("not-found", `Setting "${key}" not found.`);
        }
        if (scope.level !== "global" && !current.inspected.visible) {
            throw new ServiceError("not-found", `Setting "${key}" not found.`);
        }
        if (!current.inspected.editable) {
            throw new ServiceError(
                "forbidden",
                current.inspected.lockMessage ?? `Setting "${key}" cannot be edited at this scope.`,
            );
        }

        let validatedValue: unknown | null | undefined = patch.value;
        if (patch.value !== undefined && patch.value !== null) {
            const validator = compileSettingValidator(meta);
            const parsed = validator.safeParse(patch.value);
            if (!parsed.success) {
                const detail = parsed.error.issues.map((i) => i.message).join("; ");
                throw new ServiceError("invalid", `Invalid value for "${key}": ${detail}`);
            }
            validatedValue = parsed.data;

            const bounds = current.inspected.bounds;
            if (typeof validatedValue === "number") {
                if (bounds.min !== undefined && validatedValue < bounds.min) {
                    throw new ServiceError(
                        "invalid",
                        `Value for "${key}" must be at least ${bounds.min} (active bounds: ${JSON.stringify(bounds)}).`,
                    );
                }
                if (bounds.max !== undefined && validatedValue > bounds.max) {
                    throw new ServiceError(
                        "invalid",
                        `Value for "${key}" must be at most ${bounds.max} (active bounds: ${JSON.stringify(bounds)}).`,
                    );
                }
            } else if (
                typeof validatedValue === "boolean" &&
                meta.constraintKind === "boolean-disable-only" &&
                current.booleanForcedFalse &&
                validatedValue === true
            ) {
                throw new ServiceError(
                    "invalid",
                    `Setting "${key}" is disabled by a parent scope and cannot be enabled here.`,
                );
            }
        }

        if (
            patch.childPolicy !== undefined &&
            patch.childPolicy !== null &&
            scope.level !== "global" &&
            !canSetChildPolicy(current.parentChildPolicy, patch.childPolicy)
        ) {
            throw new ServiceError(
                "invalid",
                `childPolicy "${patch.childPolicy}" cannot widen parent policy "${current.parentChildPolicy}".`,
            );
        }

        await sql`SET LOCAL lock_timeout = '5s'`.execute(trx);
        try {
            await sql`SELECT pg_advisory_xact_lock(hashtext(${scopeTargetId(scope, key)}))`.execute(
                trx,
            );

            const existing = await trx
                .selectFrom("runtime_setting")
                .selectAll()
                .where(whereScopeMatch(scope, key))
                .forUpdate()
                .executeTakeFirst();

            const nextValue =
                validatedValue === undefined ? (existing?.value ?? null) : validatedValue;
            const nextChildPolicy: SettingChildPolicy | null =
                patch.childPolicy === undefined
                    ? (existing?.child_policy ?? null)
                    : patch.childPolicy;

            if (nextValue === null && nextChildPolicy === null) {
                if (existing) {
                    await trx.deleteFrom("runtime_setting").where("id", "=", existing.id).execute();
                    await recordAudit(trx, {
                        actor: principal,
                        action: "setting.reset",
                        targetType: "runtime_setting",
                        targetId: scopeTargetId(scope, key),
                        organizationId,
                        detail: JSON.stringify({
                            previousValue: existing.value,
                            previousChildPolicy: existing.child_policy,
                        }),
                    });
                }
            } else if (existing) {
                await trx
                    .updateTable("runtime_setting")
                    .set({
                        value:
                            nextValue === null
                                ? null
                                : sql`${JSON.stringify(nextValue)}::text::jsonb`,
                        child_policy: nextChildPolicy,
                        updated_by: principal.userId,
                        updated_at: sql`now()`,
                    })
                    .where("id", "=", existing.id)
                    .execute();
                await recordAudit(trx, {
                    actor: principal,
                    action: "setting.updated",
                    targetType: "runtime_setting",
                    targetId: scopeTargetId(scope, key),
                    organizationId,
                    detail: JSON.stringify({
                        previousValue: existing.value,
                        value: nextValue,
                        previousChildPolicy: existing.child_policy,
                        childPolicy: nextChildPolicy,
                    }),
                });
            } else {
                const serializedValue =
                    nextValue === null ? null : sql`${JSON.stringify(nextValue)}::text::jsonb`;
                const orgCol = scope.level === "global" ? null : scope.organizationId;
                const projCol =
                    scope.level === "project" || scope.level === "app" ? scope.projectId : null;
                const appCol = scope.level === "app" ? scope.appId : null;
                const conflictClause =
                    scope.level === "global"
                        ? sql`(key) WHERE scope_level = 'global'`
                        : scope.level === "organization"
                          ? sql`(organization_id, key) WHERE scope_level = 'organization'`
                          : scope.level === "project"
                            ? sql`(project_id, key) WHERE scope_level = 'project'`
                            : sql`(app_id, key) WHERE scope_level = 'app'`;
                const updateValueExpr =
                    patch.value !== undefined ? sql`EXCLUDED.value` : sql`runtime_setting.value`;
                const updatePolicyExpr =
                    patch.childPolicy !== undefined
                        ? sql`EXCLUDED.child_policy`
                        : sql`runtime_setting.child_policy`;

                await sql`
                    INSERT INTO runtime_setting (
                        scope_level, organization_id, project_id, app_id,
                        key, value, child_policy, updated_by
                    ) VALUES (
                        ${scope.level}, ${orgCol}, ${projCol}, ${appCol},
                        ${key}, ${serializedValue}, ${nextChildPolicy}, ${principal.userId}
                    )
                    ON CONFLICT ${conflictClause}
                    DO UPDATE SET
                        value = ${updateValueExpr},
                        child_policy = ${updatePolicyExpr},
                        updated_by = EXCLUDED.updated_by,
                        updated_at = now()
                `.execute(trx);
                await recordAudit(trx, {
                    actor: principal,
                    action: "setting.updated",
                    targetType: "runtime_setting",
                    targetId: scopeTargetId(scope, key),
                    organizationId,
                    detail: JSON.stringify({
                        previousValue: null,
                        value: nextValue,
                        previousChildPolicy: null,
                        childPolicy: nextChildPolicy,
                    }),
                });
            }
        } catch (err) {
            const pgErrno =
                typeof err === "object" && err !== null && "errno" in err
                    ? String((err as { errno?: unknown }).errno)
                    : undefined;
            const pgCode =
                typeof err === "object" && err !== null && "code" in err
                    ? String((err as { code?: unknown }).code)
                    : undefined;
            if (pgErrno === "55P03" || pgCode === "55P03") {
                throw new ServiceError(
                    "conflict",
                    `Setting "${key}" is currently being updated; please retry.`,
                );
            }
            throw err;
        }

        const refreshed = await resolveSettingsList(trx, scope, {
            keys: [key],
            env: options.env,
            policyProviders: options.policyProviders,
            principal,
            canManage,
        });
        return refreshed[0]!.inspected;
    });
}

export async function resetSetting(
    db: Db,
    principal: Principal,
    scope: SettingScopeRef,
    rawKey: string,
    options: RuntimeSettingsOptions = {},
): Promise<InspectedSetting> {
    return updateSetting(db, principal, scope, rawKey, { value: null, childPolicy: null }, options);
}
