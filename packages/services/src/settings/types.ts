import type {
    InspectedSetting,
    SettingBounds,
    SettingChildPolicyName,
    SettingConstraintKindName,
    SettingMeta,
    SettingScopeLevelName,
    SettingSourceName,
} from "@launchpad-kit/contracts";
import type { Principal } from "../authorization";

export type SettingScopeLevel = SettingScopeLevelName;
export type SettingConstraintKind = SettingConstraintKindName;
export type SettingChildPolicy = SettingChildPolicyName;
export type SettingSource = SettingSourceName;

export type SettingScopeRef =
    | { level: "global" }
    | { level: "organization"; organizationId: string }
    | { level: "project"; organizationId: string; projectId: string }
    | { level: "app"; organizationId: string; projectId: string; appId: string };

export type SettingEnv = Record<string, string | undefined>;

export interface SettingPolicyContext {
    readonly settingKey: string;
    readonly scope: SettingScopeRef;
    readonly principal?: Principal;
}

export interface SettingPolicyDecision {
    readonly visible: boolean;
    readonly editable: boolean;
    readonly enabled: boolean;
    readonly maxBound?: number;
    readonly minBound?: number;
    readonly reason?: string;
    readonly reasonMessage?: string;
}

export interface SettingPolicyProvider {
    readonly id: string;
    evaluate(
        ctx: SettingPolicyContext,
    ): Promise<Partial<SettingPolicyDecision>> | Partial<SettingPolicyDecision>;
}

export interface RuntimeSettingsOptions {
    env?: SettingEnv;
    policyProviders?: readonly SettingPolicyProvider[];
    restrictTo?: string[] | null;
    /** Intersects with role-derived manage permission when reporting `editable` (e.g. API key scopes). */
    allowManage?: boolean;
}

export interface KnownSettingValues {
    "deployments.maxPerApp": number;
    "deployments.autoEvictOnMax": boolean;
    "deployments.maxPerOrg": number;
    "deployments.defaultTtlSeconds": number;
    "deployments.maxTtlSeconds": number;
    "apps.maxPerOrg": number;
    "aliases.maxPerApp": number;
    "aliases.maxPerOrg": number;
    "customDomains.maxPerApp": number;
    "customDomains.maxPerOrg": number;
    "retention.rollbackSeconds": number;
    "retention.artifactSeconds": number;
}

export type KnownSettingKey = keyof KnownSettingValues;

export interface SettingMetaRecord extends SettingMeta {
    updatedAt: Date;
}

export type { InspectedSetting, SettingBounds, SettingMeta };
