import { parseDuration } from "@launchpad-kit/contracts";
import { z } from "zod";
import type { SettingBounds } from "@launchpad-kit/contracts";
import type { KnownSettingKey, KnownSettingValues } from "./types";

const DAY = 86_400;

export interface KnownSettingGuard<T = unknown> {
    readonly schema: z.ZodType<T>;
    readonly bounds?: SettingBounds;
    readonly defaultValue: T;
    readonly envVar: string;
    readonly parseEnv: (raw: string) => T | undefined;
}

function parseIntEnv(raw: string, min: number, max: number): number | undefined {
    const trimmed = raw.trim();
    if (!/^[1-9]\d{0,8}$/.test(trimmed)) return undefined;
    const value = Number(trimmed);
    return value >= min && value <= max ? value : undefined;
}

function parseDurationOrIntEnv(raw: string, min: number, max: number): number | undefined {
    const trimmed = raw.trim();
    if (/^[1-9]\d{0,8}$/.test(trimmed)) {
        const seconds = Number(trimmed);
        return seconds >= min && seconds <= max ? seconds : undefined;
    }
    const seconds = parseDuration(trimmed);
    if (seconds === null || seconds < min || seconds > max) return undefined;
    return seconds;
}

function parseBoolEnv(raw: string): boolean | undefined {
    const lower = raw.trim().toLowerCase();
    if (lower === "true" || lower === "1" || lower === "on" || lower === "yes") return true;
    if (lower === "false" || lower === "0" || lower === "off" || lower === "no") return false;
    return undefined;
}

function intGuard(
    min: number,
    max: number,
    defaultValue: number,
    envVar: string,
    duration = false,
): KnownSettingGuard<number> {
    return {
        schema: z.number().int().min(min).max(max),
        bounds: { min, max },
        defaultValue,
        envVar,
        parseEnv: (raw) =>
            duration ? parseDurationOrIntEnv(raw, min, max) : parseIntEnv(raw, min, max),
    };
}

// Hard code-side safety guards for built-in settings. Even if a row in `runtime_setting_meta`
// has a loosened `value_schema`, these bounds still protect system safety.
export const KNOWN_SETTING_GUARDS: {
    readonly [K in KnownSettingKey]: KnownSettingGuard<KnownSettingValues[K]>;
} = {
    "deployments.maxPerApp": intGuard(1, 1000, 20, "LAUNCHPAD_MAX_DEPLOYMENTS_PER_APP"),
    "deployments.autoEvictOnMax": {
        schema: z.boolean(),
        defaultValue: false,
        envVar: "LAUNCHPAD_AUTO_EVICT_ON_MAX_DEPLOYMENTS",
        parseEnv: parseBoolEnv,
    },
    "deployments.maxPerOrg": intGuard(1, 100_000, 100, "LAUNCHPAD_MAX_DEPLOYMENTS"),
    "deployments.defaultTtlSeconds": intGuard(1, 365 * DAY, 7 * DAY, "LAUNCHPAD_DEFAULT_TTL", true),
    "deployments.maxTtlSeconds": intGuard(1, 365 * DAY, 30 * DAY, "LAUNCHPAD_MAX_TTL", true),
    "apps.maxPerOrg": intGuard(1, 100_000, 10, "LAUNCHPAD_MAX_APPS"),
    "aliases.maxPerApp": intGuard(1, 1000, 5, "LAUNCHPAD_MAX_ALIASES_PER_APP"),
    "aliases.maxPerOrg": intGuard(1, 100_000, 50, "LAUNCHPAD_MAX_ALIASES"),
    "customDomains.maxPerApp": intGuard(1, 1000, 5, "LAUNCHPAD_MAX_CUSTOM_DOMAINS_PER_APP"),
    "customDomains.maxPerOrg": intGuard(1, 100_000, 50, "LAUNCHPAD_MAX_CUSTOM_DOMAINS"),
    "retention.rollbackSeconds": intGuard(
        1,
        30 * DAY,
        7 * DAY,
        "LAUNCHPAD_ROLLBACK_RETENTION",
        true,
    ),
    "retention.artifactSeconds": intGuard(
        3600,
        90 * DAY,
        7 * DAY,
        "LAUNCHPAD_ARTIFACT_RETENTION",
        true,
    ),
};

export function isKnownSettingKey(key: string): key is KnownSettingKey {
    return Object.hasOwn(KNOWN_SETTING_GUARDS, key);
}

export function getKnownSettingGuard(key: string): KnownSettingGuard | undefined {
    return isKnownSettingKey(key) ? KNOWN_SETTING_GUARDS[key] : undefined;
}

export const RUNTIME_SETTINGS_ENV_ALLOWLIST: ReadonlySet<string> = new Set(
    Object.values(KNOWN_SETTING_GUARDS).map((guard) => guard.envVar),
);

export function pickRuntimeSettingsEnv(
    env: Readonly<Record<string, string | undefined>> | undefined,
): Record<string, string | undefined> {
    if (!env) return {};
    const filtered: Record<string, string | undefined> = {};
    for (const key of RUNTIME_SETTINGS_ENV_ALLOWLIST) {
        if (env[key] !== undefined) {
            filtered[key] = env[key];
        }
    }
    return filtered;
}
