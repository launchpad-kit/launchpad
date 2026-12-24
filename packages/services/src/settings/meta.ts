import type { Database, RuntimeSettingMetaTable } from "@launchpad-kit/database";
import type { Kysely, Selectable } from "kysely";
import { z } from "zod";
import { ServiceError } from "../errors";
import { getKnownSettingGuard, RUNTIME_SETTINGS_ENV_ALLOWLIST } from "./known";
import type { SettingBounds, SettingEnv, SettingMetaRecord } from "./types";

type Db = Kysely<Database>;

const MAX_SCHEMA_DEPTH = 8;
const FORBIDDEN_SCHEMA_KEYS = new Set(["$ref", "$dynamicRef", "$recursiveRef", "$schema", "$id"]);

// Validates that a JSON Schema object stays within a safe local-only subset (no external
// references or excessive nesting) before passing it to Zod v4's `z.fromJSONSchema()`.
export function assertSafeJsonSchema(schema: unknown, depth = 0): Record<string, unknown> {
    if (depth > MAX_SCHEMA_DEPTH) {
        throw new ServiceError("invalid", "Setting value_schema exceeds maximum nesting depth.");
    }
    if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
        throw new ServiceError("invalid", "Setting value_schema must be a JSON object.");
    }
    const obj = schema as Record<string, unknown>;
    for (const [k, v] of Object.entries(obj)) {
        if (FORBIDDEN_SCHEMA_KEYS.has(k)) {
            throw new ServiceError(
                "invalid",
                `Setting value_schema must not contain forbidden keyword "${k}".`,
            );
        }
        if (v && typeof v === "object") {
            if (Array.isArray(v)) {
                for (const item of v) {
                    if (item && typeof item === "object" && !Array.isArray(item)) {
                        assertSafeJsonSchema(item, depth + 1);
                    }
                }
            } else {
                assertSafeJsonSchema(v, depth + 1);
            }
        }
    }
    return obj;
}

const validatorCache = new Map<string, z.ZodType>();

export function compileSettingValidator(meta: SettingMetaRecord): z.ZodType {
    const cacheKey = `${meta.key}:${meta.updatedAt.toISOString()}`;
    const cached = validatorCache.get(cacheKey);
    if (cached) return cached;

    const safeSchema = assertSafeJsonSchema(meta.valueSchema);
    const compiled = z.fromJSONSchema(safeSchema as Parameters<typeof z.fromJSONSchema>[0]);
    const guard = getKnownSettingGuard(meta.key);
    const validator = guard ? compiled.pipe(guard.schema) : compiled;

    if (validatorCache.size > 512) {
        validatorCache.clear();
    }
    validatorCache.set(cacheKey, validator);
    return validator;
}

export function clearSettingValidatorCache(): void {
    validatorCache.clear();
}

export function extractBaseBounds(meta: SettingMetaRecord): SettingBounds {
    const bounds: { min?: number; max?: number } = {};
    const schema = meta.valueSchema;
    if (typeof schema.minimum === "number" && Number.isFinite(schema.minimum)) {
        bounds.min = schema.minimum;
    }
    if (typeof schema.maximum === "number" && Number.isFinite(schema.maximum)) {
        bounds.max = schema.maximum;
    }
    const guard = getKnownSettingGuard(meta.key);
    if (guard?.bounds) {
        if (guard.bounds.min !== undefined) {
            bounds.min =
                bounds.min === undefined
                    ? guard.bounds.min
                    : Math.max(bounds.min, guard.bounds.min);
        }
        if (guard.bounds.max !== undefined) {
            bounds.max =
                bounds.max === undefined
                    ? guard.bounds.max
                    : Math.min(bounds.max, guard.bounds.max);
        }
    }
    return bounds;
}

export function parseEnvFallback(
    meta: SettingMetaRecord,
    env: SettingEnv | undefined,
    validator: z.ZodType,
): { hasEnv: boolean; value: unknown } {
    if (!meta.envVar || !env || !RUNTIME_SETTINGS_ENV_ALLOWLIST.has(meta.envVar)) {
        return { hasEnv: false, value: meta.defaultValue };
    }
    const raw = env[meta.envVar];
    if (raw === undefined || raw === "") return { hasEnv: false, value: meta.defaultValue };

    const guard = getKnownSettingGuard(meta.key);
    if (guard) {
        const parsed = guard.parseEnv(raw);
        if (parsed !== undefined && validator.safeParse(parsed).success) {
            return { hasEnv: true, value: parsed };
        }
        return { hasEnv: false, value: meta.defaultValue };
    }

    const schemaType = meta.valueSchema.type;
    let candidate: unknown = raw;
    if (schemaType === "boolean") {
        const lower = raw.trim().toLowerCase();
        if (lower === "true" || lower === "1" || lower === "on") candidate = true;
        else if (lower === "false" || lower === "0" || lower === "off") candidate = false;
        else return { hasEnv: false, value: meta.defaultValue };
    } else if (schemaType === "integer" || schemaType === "number") {
        const num = Number(raw.trim());
        if (!Number.isFinite(num)) return { hasEnv: false, value: meta.defaultValue };
        candidate = num;
    } else if (schemaType === "object" || schemaType === "array") {
        try {
            candidate = JSON.parse(raw);
        } catch {
            return { hasEnv: false, value: meta.defaultValue };
        }
    }

    const result = validator.safeParse(candidate);
    if (result.success) {
        return { hasEnv: true, value: result.data };
    }
    return { hasEnv: false, value: meta.defaultValue };
}

function toMetaRecord(row: Selectable<RuntimeSettingMetaTable>): SettingMetaRecord {
    const valueSchema =
        row.value_schema && typeof row.value_schema === "object" && !Array.isArray(row.value_schema)
            ? (row.value_schema as Record<string, unknown>)
            : {};
    const uiHints =
        row.ui_hints && typeof row.ui_hints === "object" && !Array.isArray(row.ui_hints)
            ? (row.ui_hints as Record<string, unknown>)
            : {};
    return {
        key: row.key,
        label: row.label,
        description: row.description,
        category: row.category,
        valueSchema,
        allowedScopes: [...row.allowed_scopes],
        constraintKind: row.constraint_kind,
        defaultValue: row.default_value,
        defaultChildPolicy: row.default_child_policy,
        envVar: row.env_var,
        uiHints,
        updatedAt: row.updated_at instanceof Date ? row.updated_at : new Date(row.updated_at),
    };
}

export async function loadSettingMeta(
    db: Db,
    keys?: readonly string[],
): Promise<SettingMetaRecord[]> {
    if (keys && keys.length === 0) return [];
    let query = db.selectFrom("runtime_setting_meta").selectAll();
    if (keys) {
        query = query.where("key", "in", [...keys]);
    }
    const rows = await query.orderBy("category").orderBy("key").execute();
    return rows.map(toMetaRecord).sort((a, b) => {
        const orderA =
            typeof a.uiHints.order === "number" ? a.uiHints.order : Number.MAX_SAFE_INTEGER;
        const orderB =
            typeof b.uiHints.order === "number" ? b.uiHints.order : Number.MAX_SAFE_INTEGER;
        if (orderA !== orderB) return orderA - orderB;
        return a.key.localeCompare(b.key);
    });
}
