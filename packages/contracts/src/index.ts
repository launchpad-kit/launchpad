import { z } from "zod";

// The versioned shapes of the controller's public HTTP API: roles, key scopes, input
// schemas a client may build and every response. Zod only, no Node, database or
// framework imports, so the SDK can use it in a browser. The controller documents and
// tests against these same schemas, so the documentation cannot drift from behaviour.

export const ORGANIZATION_ROLES = ["owner", "admin", "deployer", "viewer"] as const;
export type OrganizationRoleName = (typeof ORGANIZATION_ROLES)[number];

export const INSTANCE_ROLES = ["user", "support", "operator"] as const;
export type InstanceRoleName = (typeof INSTANCE_ROLES)[number];
export const instanceRoleSchema = z.enum(INSTANCE_ROLES);

// What an API key may be granted. Deliberately excludes managing members, keys and
// the organization itself: a key can never mint or widen credentials.
export const API_KEY_SCOPES = [
    "organization:read",
    "member:read",
    "project:read",
    "project:create",
    "project:delete",
    "app:read",
    "app:deploy",
    "app:delete",
    "app:promote",
    "app:alias:manage",
    "settings:read",
    "settings:manage",
] as const;
export type ApiKeyScopeName = (typeof API_KEY_SCOPES)[number];

export const MAX_KEY_LIFETIME_DAYS = 365;

const DURATION_UNITS = { s: 1, m: 60, h: 3600, d: 86_400 } as const;

// A lifetime such as "90m", "24h" or "7d": whole units of seconds, minutes, hours or days.
// Returns seconds, or null for anything else (no fractions, signs, spaces or zero).
export function parseDuration(text: string): number | null {
    // Any number of digits: whether the value is usable is for the safe-integer check and
    // for the caller's limit, so "31536000s" is the same lifetime as "365d".
    const match = /^([1-9][0-9]*)([smhd])$/.exec(text);
    if (!match) return null;
    const seconds = Number(match[1]) * DURATION_UNITS[match[2] as keyof typeof DURATION_UNITS];
    return Number.isSafeInteger(seconds) ? seconds : null;
}

export const durationSchema = z
    .string()
    .refine((value) => parseDuration(value) !== null, "use a whole number and s, m, h or d");

export const slugSchema = z
    .string()
    .regex(/^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$/, "use lowercase letters, digits and hyphens");
// No control or formatting characters (including bidi overrides) in display names.
export const nameSchema = z
    .string()
    .trim()
    .min(1)
    .max(80)
    .refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value), "contains control characters");

export const createProjectSchema = z.object({ name: nameSchema, slug: slugSchema });

export const createAppSchema = z.object({ slug: slugSchema });

export const createAliasSchema = z.object({ slug: slugSchema });

export const createCustomDomainSchema = z.object({
    hostname: z.string().trim().min(4).max(253).meta({
        description:
            "External apex domain or subdomain to attach (e.g. example.com or app.example.com).",
    }),
});

export const createDeploymentUnitInputSchema = z.discriminatedUnion("runtime", [
    z.strictObject({
        runtime: z.literal("static"),
        artifactId: z.uuid().optional(),
        spa: z.boolean().default(false),
    }),
    z.strictObject({
        runtime: z.literal("workerd"),
        artifactId: z.uuid(),
        entrypoint: z.string().min(1).max(128).default("index.js"),
        compatibilityDate: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/)
            .default("2026-12-01"),
    }),
    z.strictObject({
        runtime: z.literal("container"),
        image: z.string().min(1).max(256),
        port: z.number().int().min(1).max(65_535).default(8080),
        scale: z.enum(["zero", "always"]).default("zero"),
        idleTimeoutMs: z.number().int().min(1000).max(86_400_000).default(300_000),
        healthPath: z
            .string()
            .regex(/^\/[^\s?#]*$/)
            .default("/"),
        memoryMb: z.number().int().min(32).max(16_384).default(256),
        cpus: z.number().min(0.1).max(16).default(0.5),
    }),
]);
export type CreateDeploymentUnitInput = z.infer<typeof createDeploymentUnitInputSchema>;

export const createDeploymentSchema = z.object({
    artifactId: z.uuid(),
    spa: z.boolean().optional(),
    units: z
        .record(z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/), createDeploymentUnitInputSchema)
        .refine((units) => Object.keys(units).length >= 1 && Object.keys(units).length <= 16, {
            message: "units must define between 1 and 16 named runtime units.",
        })
        .optional(),
    ttl: durationSchema.optional().meta({
        description:
            "How long the deployment is kept, such as 7d. Defaults to the instance default and cannot exceed the instance maximum.",
    }),
});

export const createApiKeySchema = z
    .object({
        name: nameSchema,
        scopes: z.array(z.enum(API_KEY_SCOPES)).min(1).max(API_KEY_SCOPES.length),
        projectIds: z.array(z.uuid()).min(1).max(50).optional().meta({
            description:
                "Restrict this key to these projects. Cannot be combined with project:create.",
        }),
        expiresInDays: z.number().int().min(1).max(MAX_KEY_LIFETIME_DAYS),
    })
    .refine((input) => !input.projectIds || !input.scopes.includes("project:create"), {
        path: ["scopes"],
        message: "A project-limited API key cannot create projects.",
    });

const timestampSchema = z.string().meta({ format: "date-time" });

// How the instance is doing, for the operator. Counts, durations and operator-chosen worker
// names only: no ids, hostnames or text that came from a remote system.
export const WORKER_STATES = ["ok", "stale", "stopped"] as const;
export const statusSchema = z.strictObject({
    generatedAt: z.string().meta({ format: "date-time" }),
    dependencies: z.strictObject({ database: z.literal("ok") }),
    artifacts: z.strictObject({ stored: z.number().int(), bytes: z.number() }),
    workers: z
        .strictObject({
            state: z.enum(["off", "ok", "stale", "missing"]).meta({
                description:
                    "`off`: deployments are off. `ok`: at least one worker is beating. `stale`: workers have reported, none recently. `missing`: none ever has.",
            }),
            items: z
                .array(
                    z.strictObject({
                        name: z.string(),
                        state: z.enum(WORKER_STATES).meta({
                            description:
                                "`ok`: beating. `stopped`: stopped on purpose (a clean shutdown). `stale`: no beat for too long and no clean stop: a crash, kill, pause or lost database.",
                        }),
                        lastSeenSecondsAgo: z.number().int(),
                        runStartedAt: timestampSchema,
                    }),
                )
                .meta({ description: "Newest first, at most 20." }),
        })
        .meta({ description: "The deployment workers, from their heartbeats." }),
    leases: z
        .strictObject({
            inFlight: z.number().int(),
            expiring: z.number().int(),
            expired: z.number().int(),
        })
        .meta({
            description:
                "Deployment, deletion and promotion operations that hold a lease (counts only). `expiring` expire within the warning window; `expired` have passed their lease and are waiting for reconciliation.",
        }),
    warnings: z.array(z.string()).meta({ description: "What looks wrong, in plain words." }),
});

const role = z.enum(ORGANIZATION_ROLES);
const timestamp = timestampSchema;

// Every `code` the API can answer with. A test scans the controller for emitted codes.
export const ERROR_CODES = [
    "unauthenticated",
    "forbidden-origin",
    "too-many-requests",
    "client-address-unavailable",
    "not-found",
    "forbidden",
    "conflict",
    "invalid",
    "delivery-failed",
    "too-large",
    "timeout",
    "unavailable",
    "schema-mismatch",
    "database-unavailable",
    "internal",
] as const;

export const errorSchema = z.strictObject({
    code: z.enum(ERROR_CODES),
    status: z.number().int(),
    title: z.string(),
});

export const meSchema = z.strictObject({
    id: z.string(),
    email: z.string(),
    name: z.string(),
    role: instanceRoleSchema.meta({
        description: "Instance role; grants no organization access.",
    }),
});

export const organizationSummarySchema = z.strictObject({
    id: z.string(),
    name: z.string(),
    slug: z.string(),
    role: role.meta({ description: "The caller's role in the organization." }),
});

export const createdOrganizationSchema = z.strictObject({
    id: z.string(),
    name: z.string(),
    slug: z.string(),
});

export const memberSchema = z.strictObject({
    userId: z.string(),
    email: z.string(),
    name: z.string(),
    role,
});

export const addedMemberSchema = z.strictObject({ userId: z.string(), role });

export const projectSchema = z.strictObject({
    id: z.uuid(),
    slug: z.string(),
    name: z.string(),
    createdAt: timestamp,
});

export const createdProjectSchema = z.strictObject({
    id: z.uuid(),
    slug: z.string(),
    name: z.string(),
});

export const artifactSchema = z.strictObject({
    id: z.uuid(),
    digest: z.string().regex(/^[0-9a-f]{64}$/),
    sizeBytes: z.number().int().nonnegative(),
    expandedBytes: z.number().int().nonnegative(),
    entryCount: z.number().int().positive(),
    createdAt: timestamp,
    reused: z
        .boolean()
        .meta({ description: "True when this organization already had the same archive." }),
});

export const appSchema = z.strictObject({
    id: z.uuid(),
    projectId: z.uuid(),
    slug: z.string(),
    state: z.enum(["active", "shutting-down", "deleted"]),
    createdAt: timestamp,
});

const MAX_GENERATION = 9223372036854775807n;
// A generation is a bigint: it crosses every boundary as a decimal string, never a number.
export const generationSchema = z
    .string()
    .regex(/^(0|[1-9]\d{0,18})$/)
    .refine(
        (value) => /^(0|[1-9]\d{0,18})$/.test(value) && BigInt(value) <= MAX_GENERATION,
        "must be a decimal string no larger than 9223372036854775807",
    );

export const promoteAliasSchema = z.strictObject({
    targetDeploymentId: z.uuid(),
    expectedGeneration: generationSchema.meta({
        description: "The alias's reserved generation you saw; the request fails if it moved.",
    }),
});

export const withdrawAliasSchema = z.strictObject({ expectedGeneration: generationSchema });

export const promotionOperationSchema = z.strictObject({
    id: z.uuid(),
    aliasId: z.uuid(),
    action: z.enum(["bind", "withdraw"]),
    status: z.enum([
        "queued",
        "applying",
        "verifying",
        "succeeded",
        "failed",
        "reconciliation-needed",
        "superseded",
    ]),
    generation: generationSchema,
    expectedGeneration: generationSchema,
    previousTargetDeploymentId: z.uuid().nullable(),
    desiredTargetDeploymentId: z.uuid().nullable(),
    supersedesOperationId: z.uuid().nullable(),
    supersededByOperationId: z.uuid().nullable(),
    failureCode: z.string().nullable(),
    createdAt: timestamp,
    finishedAt: timestamp.nullable(),
});

export const appShutdownSchema = z.strictObject({
    appId: z.uuid(),
    state: z.enum(["active", "shutting-down", "deleted"]),
    withdrawalsQueued: z.number().int().min(0),
    deletionsQueued: z.number().int().min(0),
    blockedBy: z
        .array(
            z.enum([
                "aliases-disabled",
                "alias-in-progress",
                "alias-needs-reconciliation",
                "deployment-unfinished",
                "deployment-needs-reconciliation",
                "deployment-deleting",
                "deletion-needs-reconciliation",
            ]),
        )
        .meta({
            description:
                "Why the shutdown cannot finish yet. Repeat the request to continue once these clear; nothing is destroyed while a route is still live or uncertain.",
        }),
});

export const aliasSchema = z.strictObject({
    id: z.uuid(),
    appId: z.uuid(),
    slug: z.string(),
    hostname: z.string().meta({ description: "The alias's own permanent hostname." }),
    state: z.enum([
        "unbound",
        "bound",
        "binding",
        "binding-uncertain",
        "withdrawing",
        "withdrawal-uncertain",
        "withdrawn",
    ]),
    targetDeploymentId: z.uuid().nullable(),
    reservedGeneration: generationSchema,
    committedGeneration: generationSchema,
    createdAt: timestamp,
});

export const DOMAIN_VERIFICATION_STATES = ["pending", "verified"] as const;
export type DomainVerificationStateName = (typeof DOMAIN_VERIFICATION_STATES)[number];

export const DOMAIN_TLS_STATUSES = ["none", "pending", "active", "error"] as const;
export type DomainTlsStatusName = (typeof DOMAIN_TLS_STATUSES)[number];

export const customDomainDnsSchema = z.strictObject({
    txtRecordName: z.string().meta({
        description: "DNS TXT record hostname to publish for ownership verification.",
    }),
    txtRecordValue: z.string().meta({
        description: "Expected DNS TXT record value for ownership verification.",
    }),
    isApex: z.boolean().meta({
        description: "True when the hostname is a registrable apex domain rather than a subdomain.",
    }),
    routingTargetType: z.enum(["CNAME", "A_OR_ALIAS"]).meta({
        description: "Recommended DNS record type for directing traffic to the router.",
    }),
    routingTargetHint: z.string().meta({
        description: "Recommended DNS routing target value or guidance.",
    }),
});
export type CustomDomainDns = z.infer<typeof customDomainDnsSchema>;

export const customDomainSchema = z.strictObject({
    id: z.uuid(),
    appId: z.uuid(),
    hostname: z.string().meta({ description: "External custom domain hostname." }),
    state: aliasSchema.shape.state,
    targetDeploymentId: z.uuid().nullable(),
    reservedGeneration: generationSchema,
    committedGeneration: generationSchema,
    verificationState: z.enum(DOMAIN_VERIFICATION_STATES),
    verifiedAt: timestamp.nullable(),
    tlsStatus: z.enum(DOMAIN_TLS_STATUSES),
    tlsError: z.string().nullable(),
    tlsUpdatedAt: timestamp.nullable(),
    dns: customDomainDnsSchema,
    createdAt: timestamp,
});
export type CustomDomain = z.infer<typeof customDomainSchema>;

export const verifyCustomDomainResponseSchema = z.strictObject({
    domain: customDomainSchema,
    verified: z.boolean(),
    detail: z.string(),
});
export type VerifyCustomDomainResponse = z.infer<typeof verifyCustomDomainResponseSchema>;

export const withdrawCustomDomainResponseSchema = z.discriminatedUnion("mode", [
    z.strictObject({
        mode: z.literal("immediate"),
        domain: customDomainSchema,
    }),
    z.strictObject({
        mode: z.literal("operation"),
        operation: promotionOperationSchema,
    }),
]);
export type WithdrawCustomDomainResponse = z.infer<typeof withdrawCustomDomainResponseSchema>;

export const deploymentStatusSchema = z.enum([
    "queued",
    "preparing",
    "building",
    "deploying",
    "verifying",
    "succeeded",
    "failed",
    "cancelled",
    "reconciliation-needed",
]);

export const deploymentSchema = z.strictObject({
    id: z.uuid(),
    appId: z.uuid(),
    status: deploymentStatusSchema,
    desiredState: z.enum(["active", "deleting", "deleted"]),
    hostname: z.string().meta({ description: "The deployment's own permanent hostname." }),
    spa: z.boolean(),
    createdAt: timestamp,
    finishedAt: timestamp.nullable(),
    expiresAt: timestamp.meta({
        description: "Retention deadline for an unaliased deployment; no automatic deletion yet.",
    }),
    failureCode: z.string().nullable(),
    failureMessage: z.string().nullable(),
});

export const deploymentDeletionSchema = z.strictObject({
    operationId: z.uuid(),
    deploymentId: z.uuid(),
    status: z.literal("queued"),
});

export const deploymentArtifactsDeletionSchema = z.strictObject({
    deploymentId: z.uuid(),
    collected: z.array(z.uuid()),
    skipped: z.array(z.uuid()),
});
export type DeploymentArtifactsDeletion = z.infer<typeof deploymentArtifactsDeletionSchema>;

export const gcDurationSchema = z.union([z.literal("0s"), durationSchema]);

export const triggerGcSchema = z.strictObject({
    artifactRetention: gcDurationSchema
        .optional()
        .meta({ description: 'Override artifact retention window (e.g. "0s", "1h", "7d").' }),
    rollbackRetention: gcDurationSchema
        .optional()
        .meta({ description: 'Override rollback retention window (e.g. "0s", "1h", "7d").' }),
});
export type TriggerGcInput = z.infer<typeof triggerGcSchema>;

export const gcResultSchema = z.strictObject({
    expiredDeploymentsQueued: z.number().int().nonnegative(),
    artifactsCollected: z.number().int().nonnegative(),
    orphanFilesRemoved: z.number().int().nonnegative(),
    orphanFilesRestored: z.number().int().nonnegative(),
});
export type GcResult = z.infer<typeof gcResultSchema>;

export const deploymentEventSchema = z.strictObject({
    seq: z.string().regex(/^[1-9]\d*$/),
    phase: z.string(),
    level: z.enum(["info", "warn", "error"]),
    message: z.string(),
    createdAt: timestamp,
});

export const invitationSchema = z.strictObject({
    id: z.uuid(),
    email: z.string(),
    role,
    createdAt: timestamp,
    expiresAt: timestamp,
});

export const createdInvitationSchema = z.strictObject({ id: z.uuid(), email: z.string(), role });

export const invitationPreviewSchema = z.strictObject({
    email: z.string(),
    role,
    organizationName: z.string(),
    accountExists: z.boolean(),
});

export const invitationTokenSchema = z.strictObject({ token: z.string().min(20).max(200) });

export const acceptedInvitationSchema = z.strictObject({
    organizationId: z.string(),
    userId: z.string(),
    createdAccount: z.boolean(),
});

const apiKeyScope = z.enum(API_KEY_SCOPES);

export const createdApiKeySchema = z.strictObject({
    id: z.uuid(),
    name: z.string(),
    secret: z.string().meta({ description: "Shown once; it cannot be retrieved later." }),
    scopes: z.array(apiKeyScope),
    projectIds: z.array(z.uuid()).nullable(),
    expiresAt: timestamp,
});

export const apiKeyStatusSchema = z.enum(["active", "expired", "revoked", "inactive"]);
export type ApiKeyStatus = z.infer<typeof apiKeyStatusSchema>;

export const apiKeySummarySchema = z.strictObject({
    id: z.uuid(),
    name: z.string(),
    prefix: z.string(),
    scopes: z.array(z.string()).meta({
        description:
            "Scopes originally granted, including retired scope names. Metadata only: issuance and authentication accept current scopes only.",
    }),
    projectIds: z.array(z.uuid()).nullable(),
    createdBy: z.string(),
    createdAt: timestamp,
    expiresAt: timestamp,
    revokedAt: timestamp.nullable(),
    lastUsedAt: timestamp.nullable(),
    status: apiKeyStatusSchema.meta({
        description:
            "Revoked takes precedence over expired, then inactive (creator's original membership removed). Active describes credential lifecycle, not permission to perform every granted action.",
    }),
});

export const keyInfoSchema = z.strictObject({
    id: z.uuid(),
    name: z.string(),
    organizationId: z.string(),
    scopes: z.array(apiKeyScope),
    projectIds: z.array(z.uuid()).nullable(),
    expiresAt: timestamp,
});

export const okSchema = z.strictObject({ ok: z.literal(true) });

export const UNIT_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const unitNameSchema = z.string().regex(UNIT_NAME_PATTERN);

export const RUNTIME_KINDS = ["static", "workerd", "container"] as const;
export const runtimeKindSchema = z.enum(RUNTIME_KINDS);
export type RuntimeKind = z.infer<typeof runtimeKindSchema>;

export const staticUnitTargetSchema = z.strictObject({
    runtime: z.literal("static"),
    prefix: z
        .string()
        .min(1)
        .max(256)
        .refine(
            (value) =>
                value.endsWith("/") &&
                !value.startsWith("/") &&
                !value.includes("\0") &&
                !value.includes("\\") &&
                !value.split("/").includes(".."),
        ),
    spa: z.boolean(),
});
export type StaticUnitTarget = z.infer<typeof staticUnitTargetSchema>;

export const workerdUnitTargetSchema = z.strictObject({
    runtime: z.literal("workerd"),
    workerId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
    bundleKey: z
        .string()
        .min(1)
        .max(256)
        .refine(
            (value) =>
                !value.startsWith("/") &&
                !value.endsWith("/") &&
                !value.includes("\0") &&
                !value.includes("\\") &&
                !value.split("/").includes(".."),
        ),
    compatibilityDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    entrypoint: z
        .string()
        .min(1)
        .max(128)
        .refine(
            (value) =>
                !value.startsWith("/") &&
                !value.includes("\0") &&
                !value.includes("\\") &&
                !value.split("/").includes(".."),
        ),
});
export type WorkerdUnitTarget = z.infer<typeof workerdUnitTargetSchema>;

export const containerUnitTargetSchema = z.strictObject({
    runtime: z.literal("container"),
    containerName: z.string().regex(/^lp-c-[a-z0-9][a-z0-9-]{0,57}$/),
    image: z.string().min(1).max(256),
    port: z.number().int().min(1).max(65_535),
    scale: z.enum(["zero", "always"]),
    idleTimeoutMs: z.number().int().min(1000).max(86_400_000).default(300_000),
    healthPath: z
        .string()
        .regex(/^\/[^\s?#]*$/)
        .default("/"),
});
export type ContainerUnitTarget = z.infer<typeof containerUnitTargetSchema>;

export const unitTargetSchema = z.discriminatedUnion("runtime", [
    staticUnitTargetSchema,
    workerdUnitTargetSchema,
    containerUnitTargetSchema,
]);
export type UnitTarget = z.infer<typeof unitTargetSchema>;

export const routeRuleSchema = z.discriminatedUnion("type", [
    z.strictObject({
        type: z.literal("prefix"),
        path: z.string().regex(/^\/(?:[^\s?#]*)?$/),
        unit: unitNameSchema,
        stripPrefix: z.boolean().optional(),
    }),
    z.strictObject({
        type: z.literal("filesystem"),
        unit: unitNameSchema,
    }),
    z.strictObject({
        type: z.literal("fallback"),
        unit: unitNameSchema,
    }),
]);
export type RouteRule = z.infer<typeof routeRuleSchema>;

export const deploymentManifestSchema = z
    .strictObject({
        version: z.literal(1),
        deploymentId: z.uuid(),
        hostname: z.string().min(1).max(253),
        units: z.record(unitNameSchema, unitTargetSchema),
        routes: z.array(routeRuleSchema).min(1).max(64),
    })
    .refine((manifest) => Object.keys(manifest.units).length >= 1, {
        message: "A deployment manifest must define at least one unit.",
    })
    .refine(
        (manifest) => manifest.routes.every((route) => Object.hasOwn(manifest.units, route.unit)),
        {
            message: "Every route rule must reference a defined unit.",
        },
    );
export type DeploymentManifest = z.infer<typeof deploymentManifestSchema>;

export const ENV_VAR_KEY_PATTERN = /^[A-Z_][A-Z0-9_]{0,127}$/;
export const envVarKeySchema = z.string().regex(ENV_VAR_KEY_PATTERN);

export const upsertEnvVarSchema = z.strictObject({
    key: envVarKeySchema,
    value: z.string().max(16_384),
    secret: z.boolean().default(true),
    unitName: unitNameSchema.optional(),
});
export type UpsertEnvVarInput = z.infer<typeof upsertEnvVarSchema>;

export const envVarSummarySchema = z.strictObject({
    id: z.uuid(),
    key: envVarKeySchema,
    unitName: z.string(),
    secret: z.boolean(),
    value: z.string().nullable(),
    updatedAt: timestamp,
});
export type EnvVarSummary = z.infer<typeof envVarSummarySchema>;

export const multiUnitConfigSchema = z
    .strictObject({
        units: z.record(
            unitNameSchema,
            z.discriminatedUnion("runtime", [
                z.strictObject({
                    runtime: z.literal("static"),
                    dir: z.string().min(1).max(256),
                    spa: z.boolean().default(false),
                }),
                z.strictObject({
                    runtime: z.literal("workerd"),
                    dir: z.string().min(1).max(256),
                    entrypoint: z.string().min(1).max(128).default("index.js"),
                    compatibilityDate: z
                        .string()
                        .regex(/^\d{4}-\d{2}-\d{2}$/)
                        .default("2026-12-01"),
                }),
                z.strictObject({
                    runtime: z.literal("container"),
                    image: z.string().min(1).max(256),
                    port: z.number().int().min(1).max(65_535).default(8080),
                    scale: z.enum(["zero", "always"]).default("zero"),
                    idleTimeoutMs: z.number().int().min(1000).max(86_400_000).default(300_000),
                    healthPath: z
                        .string()
                        .regex(/^\/[^\s?#]*$/)
                        .default("/"),
                    memoryMb: z.number().int().min(32).max(16_384).default(256),
                    cpus: z.number().min(0.1).max(16).default(0.5),
                }),
            ]),
        ),
        routes: z.array(routeRuleSchema).min(1).max(64),
    })
    .refine((cfg) => Object.keys(cfg.units).length >= 1, {
        message: "At least one unit must be defined.",
    })
    .refine((cfg) => cfg.routes.every((route) => Object.hasOwn(cfg.units, route.unit)), {
        message: "Every route rule must reference a defined unit.",
    });
export type MultiUnitConfig = z.infer<typeof multiUnitConfigSchema>;

export const SETTING_SCOPE_LEVELS = ["global", "organization", "project", "app"] as const;
export const settingScopeLevelSchema = z.enum(SETTING_SCOPE_LEVELS);
export type SettingScopeLevelName = z.infer<typeof settingScopeLevelSchema>;

export const SETTING_CONSTRAINT_KINDS = ["max", "min", "boolean-disable-only", "none"] as const;
export const settingConstraintKindSchema = z.enum(SETTING_CONSTRAINT_KINDS);
export type SettingConstraintKindName = z.infer<typeof settingConstraintKindSchema>;

export const SETTING_CHILD_POLICIES = ["hidden", "locked", "editable"] as const;
export const settingChildPolicySchema = z.enum(SETTING_CHILD_POLICIES);
export type SettingChildPolicyName = z.infer<typeof settingChildPolicySchema>;

export const SETTING_SOURCES = [
    "default",
    "env",
    "global",
    "organization",
    "project",
    "app",
] as const;
export const settingSourceSchema = z.enum(SETTING_SOURCES);
export type SettingSourceName = z.infer<typeof settingSourceSchema>;

export const SETTING_KEY_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
export const settingKeySchema = z.string().regex(SETTING_KEY_PATTERN);

export const settingBoundsSchema = z.strictObject({
    min: z.number().optional(),
    max: z.number().optional(),
});
export type SettingBounds = z.infer<typeof settingBoundsSchema>;

export const settingMetaSchema = z.strictObject({
    key: settingKeySchema,
    label: z.string(),
    description: z.string(),
    category: z.string(),
    valueSchema: z.record(z.string(), z.unknown()),
    allowedScopes: z.array(settingScopeLevelSchema).min(1),
    constraintKind: settingConstraintKindSchema,
    defaultValue: z.unknown(),
    defaultChildPolicy: settingChildPolicySchema,
    envVar: z.string().nullable(),
    uiHints: z.record(z.string(), z.unknown()),
});
export type SettingMeta = z.infer<typeof settingMetaSchema>;

export const inspectedSettingSchema = z.strictObject({
    meta: settingMetaSchema,
    effectiveValue: z.unknown(),
    configuredValue: z.unknown().nullable(),
    inheritedValue: z.unknown(),
    source: settingSourceSchema,
    bounds: settingBoundsSchema,
    clamped: z.boolean(),
    visible: z.boolean(),
    editable: z.boolean(),
    childPolicy: settingChildPolicySchema.nullable(),
    effectiveChildPolicy: settingChildPolicySchema,
    lockReason: z.string().nullable(),
    lockMessage: z.string().nullable(),
});
export type InspectedSetting = z.infer<typeof inspectedSettingSchema>;

export const settingsListSchema = z.strictObject({
    scope: settingScopeLevelSchema,
    items: z.array(inspectedSettingSchema),
});
export type SettingsList = z.infer<typeof settingsListSchema>;

export const updateSettingSchema = z
    .strictObject({
        value: z.unknown().nullable().optional(),
        childPolicy: settingChildPolicySchema.nullable().optional(),
    })
    .refine((input) => input.value !== undefined || input.childPolicy !== undefined, {
        message: "Provide value, childPolicy, or both.",
    });
export type UpdateSettingInput = z.infer<typeof updateSettingSchema>;

export const USER_STATUS_FILTERS = ["all", "active", "disabled"] as const;
export type UserStatusFilter = (typeof USER_STATUS_FILTERS)[number];

export const userSummarySchema = z.strictObject({
    id: z.string(),
    email: z.string(),
    name: z.string(),
    role: instanceRoleSchema,
    emailVerified: z.boolean(),
    disabledAt: timestampSchema.nullable(),
    createdAt: timestampSchema,
    activeSessionCount: z.number().int(),
    organizationCount: z.number().int(),
});
export type UserSummary = z.infer<typeof userSummarySchema>;

export const provisionUserSchema = z.strictObject({
    email: z.string().trim().toLowerCase().pipe(z.email()),
    name: nameSchema,
    password: z.string().min(12).max(128),
});
export type ProvisionUserInput = z.infer<typeof provisionUserSchema>;

export const provisionedUserSchema = z.strictObject({
    id: z.string(),
    email: z.string(),
    name: z.string(),
    role: instanceRoleSchema,
});
export type ProvisionedUser = z.infer<typeof provisionedUserSchema>;

export const changeUserRoleSchema = z.strictObject({
    role: instanceRoleSchema,
});
export type ChangeUserRoleInput = z.infer<typeof changeUserRoleSchema>;

export const resetUserPasswordSchema = z.strictObject({
    password: z.string().min(12).max(128),
});
export type ResetUserPasswordInput = z.infer<typeof resetUserPasswordSchema>;

export const resetUserPasswordResultSchema = z.strictObject({
    id: z.string(),
    email: z.string(),
    revokedSessions: z.number().int(),
    revokedKeys: z.number().int(),
});
export type ResetUserPasswordResult = z.infer<typeof resetUserPasswordResultSchema>;

export const revokeUserCredentialsResultSchema = z.strictObject({
    revokedSessions: z.number().int(),
    revokedKeys: z.number().int(),
    revokedTokens: z.number().int(),
});
export type RevokeUserCredentialsResult = z.infer<typeof revokeUserCredentialsResultSchema>;

export const userDisableResultSchema = z.strictObject({
    id: z.string(),
    disabledAt: timestampSchema,
    revokedSessions: z.number().int(),
    revokedKeys: z.number().int(),
});
export type UserDisableResult = z.infer<typeof userDisableResultSchema>;

export const userEnableResultSchema = z.strictObject({
    id: z.string(),
    disabledAt: z.null(),
});
export type UserEnableResult = z.infer<typeof userEnableResultSchema>;
