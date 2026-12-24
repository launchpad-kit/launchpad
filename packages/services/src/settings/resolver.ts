import type { Database, RuntimeSettingTable } from "@launchpad-kit/database";
import type { Kysely, Selectable } from "kysely";
import { ServiceError } from "../errors";
import type { Principal } from "../authorization";
import { getKnownSettingGuard } from "./known";
import {
    compileSettingValidator,
    extractBaseBounds,
    loadSettingMeta,
    parseEnvFallback,
} from "./meta";
import { evaluatePolicyProviders, narrowChildPolicy } from "./policy";
import type {
    InspectedSetting,
    KnownSettingKey,
    KnownSettingValues,
    RuntimeSettingsOptions,
    SettingBounds,
    SettingChildPolicy,
    SettingMetaRecord,
    SettingPolicyDecision,
    SettingScopeLevel,
    SettingScopeRef,
    SettingSource,
} from "./types";

type Db = Kysely<Database>;

export function resolveScopeChain(scope: SettingScopeRef): SettingScopeRef[] {
    switch (scope.level) {
        case "global":
            return [{ level: "global" }];
        case "organization":
            return [
                { level: "global" },
                { level: "organization", organizationId: scope.organizationId },
            ];
        case "project":
            return [
                { level: "global" },
                { level: "organization", organizationId: scope.organizationId },
                {
                    level: "project",
                    organizationId: scope.organizationId,
                    projectId: scope.projectId,
                },
            ];
        case "app":
            return [
                { level: "global" },
                { level: "organization", organizationId: scope.organizationId },
                {
                    level: "project",
                    organizationId: scope.organizationId,
                    projectId: scope.projectId,
                },
                {
                    level: "app",
                    organizationId: scope.organizationId,
                    projectId: scope.projectId,
                    appId: scope.appId,
                },
            ];
    }
}

export function scopeRowKey(scope: SettingScopeRef, key: string): string {
    return `${scope.level}:${key}`;
}

async function fetchChainRows(
    db: Db,
    scope: SettingScopeRef,
    keys?: readonly string[],
): Promise<Map<string, Selectable<RuntimeSettingTable>>> {
    if (keys && keys.length === 0) return new Map();

    let query = db.selectFrom("runtime_setting").selectAll();
    if (keys) {
        query = query.where("key", "in", [...keys]);
    }
    query = query.where((eb) => {
        const clauses = [eb("scope_level", "=", "global")];
        if (scope.level === "organization" || scope.level === "project" || scope.level === "app") {
            clauses.push(
                eb.and([
                    eb("scope_level", "=", "organization"),
                    eb("organization_id", "=", scope.organizationId),
                ]),
            );
        }
        if (scope.level === "project" || scope.level === "app") {
            clauses.push(
                eb.and([
                    eb("scope_level", "=", "project"),
                    eb("organization_id", "=", scope.organizationId),
                    eb("project_id", "=", scope.projectId),
                ]),
            );
        }
        if (scope.level === "app") {
            clauses.push(
                eb.and([
                    eb("scope_level", "=", "app"),
                    eb("organization_id", "=", scope.organizationId),
                    eb("project_id", "=", scope.projectId),
                    eb("app_id", "=", scope.appId),
                ]),
            );
        }
        return eb.or(clauses);
    });

    const rows = await query.execute();
    const map = new Map<string, Selectable<RuntimeSettingTable>>();
    for (const row of rows) {
        map.set(`${row.scope_level}:${row.key}`, row);
    }
    return map;
}

function intersectBounds(
    base: SettingBounds,
    min?: number,
    max?: number,
    isInteger = false,
    key?: string,
): SettingBounds {
    const next: { min?: number; max?: number } = { ...base };
    if (min !== undefined && Number.isFinite(min)) {
        const normalizedMin = isInteger ? Math.ceil(min) : min;
        next.min = next.min === undefined ? normalizedMin : Math.max(next.min, normalizedMin);
    }
    if (max !== undefined && Number.isFinite(max)) {
        const normalizedMax = isInteger ? Math.floor(max) : max;
        next.max = next.max === undefined ? normalizedMax : Math.min(next.max, normalizedMax);
    }
    if (next.min !== undefined && next.max !== undefined && next.min > next.max) {
        throw new ServiceError(
            "conflict",
            `Conflicting bounds for setting${key ? ` "${key}"` : ""}: min (${next.min}) exceeds max (${next.max}).`,
        );
    }
    return next;
}

function clampValue(
    value: unknown,
    bounds: SettingBounds,
    constraintKind: SettingMetaRecord["constraintKind"],
    booleanForcedFalse: boolean,
): { value: unknown; clamped: boolean } {
    if (typeof value === "number" && Number.isFinite(value)) {
        let next = value;
        if (bounds.max !== undefined && next > bounds.max) next = bounds.max;
        if (bounds.min !== undefined && next < bounds.min) next = bounds.min;
        return { value: next, clamped: next !== value };
    }
    if (
        typeof value === "boolean" &&
        constraintKind === "boolean-disable-only" &&
        booleanForcedFalse &&
        value === true
    ) {
        return { value: false, clamped: true };
    }
    return { value, clamped: false };
}

export interface EvaluatedSettingInternal {
    inspected: InspectedSetting;
    parentChildPolicy: SettingChildPolicy;
    booleanForcedFalse: boolean;
}

export async function evaluateSettingForScope(
    meta: SettingMetaRecord,
    chain: readonly SettingScopeRef[],
    rowsByScopeKey: ReadonlyMap<string, Selectable<RuntimeSettingTable>>,
    targetScope: SettingScopeRef,
    options: {
        env?: RuntimeSettingsOptions["env"];
        policyProviders?: RuntimeSettingsOptions["policyProviders"];
        principal?: Principal;
        canManage?: boolean;
    } = {},
): Promise<EvaluatedSettingInternal> {
    const validator = compileSettingValidator(meta);
    let bounds = extractBaseBounds(meta);
    const envFallback = parseEnvFallback(meta, options.env, validator);
    let effectiveValue: unknown = envFallback.value;
    let source: SettingSource = envFallback.hasEnv ? "env" : "default";
    let inheritedValue: unknown = effectiveValue;
    let configuredValue: unknown | null = null;
    let configuredChildPolicy: SettingChildPolicy | null = null;
    let clamped = false;
    let booleanForcedFalse = false;
    let effectiveChildPolicy: SettingChildPolicy = meta.defaultChildPolicy;

    let targetBounds: SettingBounds = { ...bounds };
    let targetParentChildPolicy: SettingChildPolicy = meta.defaultChildPolicy;
    let targetBooleanForcedFalse = false;
    let targetPolicy: SettingPolicyDecision = { visible: true, editable: true, enabled: true };

    const targetAllowed = meta.allowedScopes.includes(targetScope.level);

    for (const step of chain) {
        const isTarget = step.level === targetScope.level;
        const stepAllowed = meta.allowedScopes.includes(step.level);
        if (!stepAllowed) {
            if (isTarget) {
                targetBounds = { ...bounds };
                targetParentChildPolicy = effectiveChildPolicy;
                targetBooleanForcedFalse = booleanForcedFalse;
                inheritedValue = effectiveValue;
            }
            continue;
        }

        const policy = await evaluatePolicyProviders(options.policyProviders, {
            settingKey: meta.key,
            scope: step,
            principal: options.principal,
        });

        // Intersect policy dynamic bounds and immediately clamp effectiveValue even if
        // this scope has no stored row (so plan caps clamp inherited defaults automatically).
        const isInteger = meta.valueSchema.type === "integer";
        bounds = intersectBounds(bounds, policy.minBound, policy.maxBound, isInteger, meta.key);
        const preClamp = clampValue(
            effectiveValue,
            bounds,
            meta.constraintKind,
            booleanForcedFalse,
        );
        effectiveValue = preClamp.value;
        if (isTarget) {
            targetBounds = { ...bounds };
            targetParentChildPolicy = effectiveChildPolicy;
            targetBooleanForcedFalse = booleanForcedFalse;
            targetPolicy = policy;
            inheritedValue = effectiveValue;
            if (preClamp.clamped) {
                clamped = true;
            }
        }

        const row = rowsByScopeKey.get(`${step.level}:${meta.key}`);
        if (isTarget && row) {
            configuredValue = row.value ?? null;
            configuredChildPolicy = row.child_policy ?? null;
        }

        const parentAllowsOverride = step.level === "global" || effectiveChildPolicy === "editable";

        if (row && row.value !== null && row.value !== undefined) {
            if (policy.enabled && parentAllowsOverride) {
                const parsed = validator.safeParse(row.value);
                if (parsed.success) {
                    const postClamp = clampValue(
                        parsed.data,
                        bounds,
                        meta.constraintKind,
                        booleanForcedFalse,
                    );
                    effectiveValue = postClamp.value;
                    source = step.level;
                    if (isTarget) {
                        clamped = postClamp.clamped;
                    }
                } else {
                    console.warn(
                        `Ignoring invalid runtime_setting value for ${meta.key} at scope ${step.level}.`,
                    );
                }
            }
        }

        // Narrow bounds for descendant scopes based on the effective value at this level.
        if (typeof effectiveValue === "number" && Number.isFinite(effectiveValue)) {
            if (meta.constraintKind === "max") {
                bounds = intersectBounds(bounds, undefined, effectiveValue, isInteger, meta.key);
            } else if (meta.constraintKind === "min") {
                bounds = intersectBounds(bounds, effectiveValue, undefined, isInteger, meta.key);
            }
        } else if (
            typeof effectiveValue === "boolean" &&
            meta.constraintKind === "boolean-disable-only" &&
            effectiveValue === false
        ) {
            booleanForcedFalse = true;
        }

        // Update child_policy for descendants. Even when an ancestor locks overrides,
        // enabled descendant rows can still narrow visibility further (e.g. locked -> hidden).
        if (step.level === "global") {
            effectiveChildPolicy = row?.child_policy ?? meta.defaultChildPolicy;
        } else if (policy.enabled) {
            effectiveChildPolicy = narrowChildPolicy(effectiveChildPolicy, row?.child_policy);
        }
    }

    const canManage = options.canManage ?? false;
    let visible = true;
    let editable = false;
    let lockReason: string | null = null;
    let lockMessage: string | null = null;

    if (!targetAllowed) {
        visible = false;
        editable = false;
        lockReason = "scope_not_allowed";
        lockMessage = `Setting "${meta.key}" is not configurable at ${targetScope.level} scope.`;
    } else if (targetScope.level === "global") {
        visible = targetPolicy.visible;
        editable = visible && canManage && targetPolicy.editable;
        if (!targetPolicy.visible || !targetPolicy.editable) {
            lockReason = targetPolicy.reason ?? "blocked_by_policy";
            lockMessage = targetPolicy.reasonMessage ?? "Blocked by policy.";
        } else if (!canManage) {
            lockReason = "insufficient_role";
            lockMessage = "Operator role is required to edit global settings.";
        }
    } else if (targetParentChildPolicy === "hidden") {
        visible = false;
        editable = false;
        lockReason = "hidden_by_parent";
        lockMessage = "This setting is hidden by a parent scope.";
    } else if (targetParentChildPolicy === "locked") {
        visible = targetPolicy.visible;
        editable = false;
        lockReason = targetPolicy.reason ?? "locked_by_parent";
        lockMessage = targetPolicy.reasonMessage ?? "This setting is locked by a parent scope.";
    } else {
        visible = targetPolicy.visible;
        editable = visible && canManage && targetPolicy.editable;
        if (!targetPolicy.visible || !targetPolicy.editable) {
            lockReason = targetPolicy.reason ?? "blocked_by_policy";
            lockMessage = targetPolicy.reasonMessage ?? "Blocked by policy.";
        } else if (!canManage) {
            lockReason = "insufficient_role";
            lockMessage = "Admin or owner role is required to edit settings.";
        }
    }

    const inspected: InspectedSetting = {
        meta: {
            key: meta.key,
            label: meta.label,
            description: meta.description,
            category: meta.category,
            valueSchema: meta.valueSchema,
            allowedScopes: meta.allowedScopes,
            constraintKind: meta.constraintKind,
            defaultValue: meta.defaultValue,
            defaultChildPolicy: meta.defaultChildPolicy,
            envVar: meta.envVar,
            uiHints: meta.uiHints,
        },
        effectiveValue,
        configuredValue,
        inheritedValue,
        source,
        bounds: targetBounds,
        clamped,
        visible,
        editable,
        childPolicy: configuredChildPolicy,
        effectiveChildPolicy,
        lockReason,
        lockMessage,
    };

    return {
        inspected,
        parentChildPolicy: targetParentChildPolicy,
        booleanForcedFalse: targetBooleanForcedFalse,
    };
}

export async function resolveSettingsList(
    db: Db,
    scope: SettingScopeRef,
    options: {
        keys?: readonly string[];
        env?: RuntimeSettingsOptions["env"];
        policyProviders?: RuntimeSettingsOptions["policyProviders"];
        principal?: Principal;
        canManage?: boolean;
    } = {},
): Promise<EvaluatedSettingInternal[]> {
    const chain = resolveScopeChain(scope);
    const [metas, rows] = await Promise.all([
        loadSettingMeta(db, options.keys),
        fetchChainRows(db, scope, options.keys),
    ]);
    const results: EvaluatedSettingInternal[] = [];
    for (const meta of metas) {
        results.push(
            await evaluateSettingForScope(meta, chain, rows, scope, {
                env: options.env,
                policyProviders: options.policyProviders,
                principal: options.principal,
                canManage: options.canManage,
            }),
        );
    }
    return results;
}

// Fast typed resolution for hot paths like `createDeployment`. Accepts a Kysely transaction
// so resolution runs inside the same transaction/lock as the mutating operation.
export async function resolveEffectiveSettings<K extends KnownSettingKey>(
    db: Db,
    scope: SettingScopeRef,
    keys: readonly K[],
    options: Pick<RuntimeSettingsOptions, "env" | "policyProviders"> = {},
): Promise<{ [P in K]: KnownSettingValues[P] }> {
    const evaluated = await resolveSettingsList(db, scope, {
        keys,
        env: options.env,
        policyProviders: options.policyProviders,
    });
    const byKey = new Map(evaluated.map((item) => [item.inspected.meta.key, item.inspected]));
    const out = {} as { [P in K]: KnownSettingValues[P] };
    for (const key of keys) {
        const entry = byKey.get(key);
        const guard = getKnownSettingGuard(key)!;
        if (entry) {
            const parsed = guard.schema.safeParse(entry.effectiveValue);
            out[key] = (
                parsed.success ? parsed.data : guard.defaultValue
            ) as KnownSettingValues[typeof key];
        } else {
            const rawEnv = options.env?.[guard.envVar];
            const fromEnv = rawEnv ? guard.parseEnv(rawEnv) : undefined;
            out[key] = (
                fromEnv !== undefined ? fromEnv : guard.defaultValue
            ) as KnownSettingValues[typeof key];
        }
    }
    return out;
}

export function isScopeAllowedForLevel(
    allowedScopes: readonly SettingScopeLevel[],
    level: SettingScopeLevel,
): boolean {
    return allowedScopes.includes(level);
}
