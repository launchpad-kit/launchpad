import {
    createCustomDomainSchema,
    withdrawAliasSchema,
    type CustomDomain,
    type VerifyCustomDomainResponse,
    type WithdrawCustomDomainResponse,
} from "@launchpad-kit/contracts";
import type { Database } from "@launchpad-kit/database";
import { type Kysely, sql } from "kysely";
import { requireAliasesOn, type AliasDeps } from "./aliases";
import type { CustomDomainConfig, CustomDomainSettings } from "./app-routing-config";
import type { Principal } from "./authorization";
import { lockOrganizationQuota } from "./apps";
import { randomHex } from "./crypto";
import { withModelMutation } from "./deployment-recovery";
import {
    buildDnsInstructions,
    defaultDnsTxtResolver,
    validateCustomDomainHostname,
    verifyDnsTxtRecord,
    type DnsTxtResolver,
} from "./dns-verify";
import { isUniqueViolation, ServiceError } from "./errors";
import { isUuid } from "./ids";
import { parseInput, recordAudit, requireMembership } from "./organizations";
import { orderedRows, pageRows, type PageRequest, type PageSpec } from "./pagination";
import { reservePromotionOperation } from "./promotion-reserve";
import { resolveEffectiveSettings } from "./settings";

type Db = Kysely<Database>;
const databaseNow = sql<Date>`clock_timestamp()`;

export interface CustomDomainDeps extends AliasDeps {
    customDomains: CustomDomainSettings;
    dnsResolver?: DnsTxtResolver;
}

const visible = (restrictTo: string[] | null | undefined, projectId: string) =>
    !restrictTo || restrictTo.includes(projectId);

export function requireCustomDomainsOn(deps: CustomDomainDeps): CustomDomainConfig {
    requireAliasesOn(deps);
    if (!deps.customDomains.enabled) {
        throw new ServiceError("unavailable", "Custom domains are turned off on this instance.");
    }
    return deps.customDomains;
}

const CUSTOM_DOMAIN_COLUMNS = [
    "app_alias.id",
    "app_alias.app_id as appId",
    "app_alias.hostname",
    "app_alias.state",
    "app_alias.target_deployment_id as targetDeploymentId",
    "app_alias.reserved_generation as reservedGeneration",
    "app_alias.committed_generation as committedGeneration",
    "app_alias.verification_state as verificationState",
    "app_alias.verification_token as verificationToken",
    "app_alias.verified_at as verifiedAt",
    "app_alias.tls_status as tlsStatus",
    "app_alias.tls_error as tlsError",
    "app_alias.tls_updated_at as tlsUpdatedAt",
    "app_alias.created_at as createdAt",
] as const;

type RawCustomDomainRow = {
    id: string;
    appId: string;
    hostname: string;
    state: CustomDomain["state"];
    targetDeploymentId: string | null;
    reservedGeneration: unknown;
    committedGeneration: unknown;
    verificationState: CustomDomain["verificationState"];
    verificationToken: string | null;
    verifiedAt: Date | null;
    tlsStatus: CustomDomain["tlsStatus"];
    tlsError: string | null;
    tlsUpdatedAt: Date | null;
    createdAt: Date;
};

function shape(
    row: RawCustomDomainRow,
    config?: Pick<CustomDomainConfig, "cnameTarget" | "apexIpv4">,
): CustomDomain {
    return {
        id: row.id,
        appId: row.appId,
        hostname: row.hostname,
        state: row.state,
        targetDeploymentId: row.targetDeploymentId,
        reservedGeneration: String(row.reservedGeneration),
        committedGeneration: String(row.committedGeneration),
        verificationState: row.verificationState,
        verifiedAt: row.verifiedAt ? row.verifiedAt.toISOString() : null,
        tlsStatus: row.tlsStatus,
        tlsError: row.tlsError,
        tlsUpdatedAt: row.tlsUpdatedAt ? row.tlsUpdatedAt.toISOString() : null,
        dns: buildDnsInstructions(row.hostname, row.verificationToken ?? "", config),
        createdAt: row.createdAt.toISOString(),
    };
}

// Attaches an external custom domain (apex or subdomain) to an app in `pending` verification state.
// Pending claims do not reserve global hostname uniqueness; competing orgs may hold pending claims
// until one org proves ownership via DNS TXT verification.
export async function createCustomDomain(
    db: Db,
    principal: Principal,
    organizationId: string,
    appId: string,
    input: unknown,
    deps: CustomDomainDeps,
    restrictTo?: string[] | null,
): Promise<CustomDomain> {
    await requireMembership(db, principal, organizationId, "app:alias:manage");
    const config = requireCustomDomainsOn(deps);
    if (!isUuid(appId)) throw new ServiceError("not-found", "App not found.");
    const data = parseInput(createCustomDomainSchema, input);
    const validated = validateCustomDomainHostname(data.hostname, config);

    try {
        return await withModelMutation(db, deps.dataDir, async (trx) => {
            await lockOrganizationQuota(trx, organizationId);
            await requireMembership(trx, principal, organizationId, "app:alias:manage");
            const app = await trx
                .selectFrom("app")
                .select(["id", "project_id"])
                .where("id", "=", appId)
                .where("organization_id", "=", organizationId)
                .where("state", "=", "active")
                .forUpdate()
                .executeTakeFirst();
            if (!app || !visible(restrictTo, app.project_id)) {
                throw new ServiceError("not-found", "App not found.");
            }
            const resolved = await resolveEffectiveSettings(
                trx,
                {
                    level: "app",
                    organizationId,
                    projectId: app.project_id,
                    appId,
                },
                ["customDomains.maxPerApp", "customDomains.maxPerOrg"],
                {
                    env: {
                        LAUNCHPAD_MAX_CUSTOM_DOMAINS_PER_APP: String(config.maxCustomDomainsPerApp),
                        LAUNCHPAD_MAX_CUSTOM_DOMAINS: String(config.maxCustomDomains),
                        ...deps.runtimeSettingsEnv,
                    },
                    policyProviders: deps.settingPolicyProviders,
                },
            );
            const count = async (column: "app_id" | "organization_id", value: string) =>
                Number(
                    (
                        await trx
                            .selectFrom("app_alias")
                            .select((eb) => eb.fn.countAll<string>().as("n"))
                            .where(column, "=", value)
                            .where("kind", "=", "custom")
                            .where("state", "<>", "withdrawn")
                            .executeTakeFirstOrThrow()
                    ).n,
                );
            if ((await count("app_id", appId)) >= resolved["customDomains.maxPerApp"]) {
                throw new ServiceError("conflict", "This app has too many custom domains.");
            }
            if (
                (await count("organization_id", organizationId)) >=
                resolved["customDomains.maxPerOrg"]
            ) {
                throw new ServiceError(
                    "conflict",
                    "This organization has too many custom domains.",
                );
            }
            const reservedGenerated = await trx
                .selectFrom("hostname_reservation")
                .select("hostname")
                .where("hostname", "=", validated.hostname)
                .executeTakeFirst();
            if (reservedGenerated) {
                throw new ServiceError("conflict", "That hostname is reserved by the platform.");
            }
            const activeVerified = await trx
                .selectFrom("app_alias")
                .select("id")
                .where("kind", "=", "custom")
                .where("hostname", "=", validated.hostname)
                .where("verification_state", "=", "verified")
                .where("state", "<>", "withdrawn")
                .executeTakeFirst();
            if (activeVerified) {
                throw new ServiceError(
                    "conflict",
                    "This custom domain is already verified and active.",
                );
            }

            const verificationToken = randomHex(16);
            const inserted = await trx
                .insertInto("app_alias")
                .values({
                    organization_id: organizationId,
                    app_id: appId,
                    kind: "custom",
                    slug: null,
                    hostname: validated.hostname,
                    verification_state: "pending",
                    verification_token: verificationToken,
                    tls_status: "none",
                    created_by: principal.userId,
                })
                .returning("id")
                .executeTakeFirstOrThrow();

            await recordAudit(trx, {
                actor: principal,
                action: "custom-domain.created",
                targetType: "alias",
                targetId: inserted.id,
                organizationId,
                detail: validated.hostname,
            });

            const row = await trx
                .selectFrom("app_alias")
                .select([...CUSTOM_DOMAIN_COLUMNS])
                .where("app_alias.id", "=", inserted.id)
                .executeTakeFirstOrThrow();
            return shape(row, config);
        });
    } catch (error) {
        if (isUniqueViolation(error)) {
            throw new ServiceError(
                "conflict",
                "This app already has an active claim for that custom domain.",
            );
        }
        throw error;
    }
}

// Verifies DNS TXT ownership (`_launchpad.<hostname>`) outside any DB transaction, then atomically
// activates the claim under a per-hostname advisory lock, initializing `reserved_generation` from
// the highest prior generation recorded for that hostname so reclaimed hostnames strictly advance
// past any prior owner's withdrawal generation.
export async function verifyCustomDomain(
    db: Db,
    principal: Principal,
    organizationId: string,
    domainId: string,
    deps: CustomDomainDeps,
    restrictTo?: string[] | null,
): Promise<VerifyCustomDomainResponse> {
    await requireMembership(db, principal, organizationId, "app:alias:manage");
    const config = requireCustomDomainsOn(deps);
    if (!isUuid(domainId)) throw new ServiceError("not-found", "Custom domain not found.");

    const initial = await db
        .selectFrom("app_alias")
        .innerJoin("app", "app.id", "app_alias.app_id")
        .select([...CUSTOM_DOMAIN_COLUMNS, "app.project_id as projectId", "app.state as appState"])
        .where("app_alias.id", "=", domainId)
        .where("app_alias.organization_id", "=", organizationId)
        .where("app_alias.kind", "=", "custom")
        .where("app.state", "<>", "deleted")
        .executeTakeFirst();
    if (!initial || !visible(restrictTo, initial.projectId)) {
        throw new ServiceError("not-found", "Custom domain not found.");
    }
    if (initial.state === "withdrawn") {
        throw new ServiceError("conflict", "This custom domain is withdrawn.");
    }
    if (initial.verificationState === "verified") {
        return {
            domain: shape(initial, config),
            verified: true,
            detail: "Custom domain is already verified.",
        };
    }
    if (initial.appState !== "active") {
        throw new ServiceError("not-found", "Custom domain not found.");
    }

    const dnsResult = await verifyDnsTxtRecord(
        initial.hostname,
        initial.verificationToken ?? "",
        deps.dnsResolver ?? defaultDnsTxtResolver,
    );
    if (!dnsResult.verified) {
        return {
            domain: shape(initial, config),
            verified: false,
            detail: dnsResult.reason,
        };
    }

    try {
        const updated = await withModelMutation(db, deps.dataDir, async (trx) => {
            await requireMembership(trx, principal, organizationId, "app:alias:manage");
            // Serialize activation and generation-floor lookup per hostname.
            await sql`SELECT pg_advisory_xact_lock(hashtextextended(${initial.hostname}, 0))`.execute(
                trx,
            );
            const app = await trx
                .selectFrom("app")
                .select(["id", "state", "project_id"])
                .where("id", "=", initial.appId)
                .where("organization_id", "=", organizationId)
                .forUpdate()
                .executeTakeFirst();
            if (!app || app.state !== "active" || !visible(restrictTo, app.project_id)) {
                throw new ServiceError("not-found", "Custom domain not found.");
            }
            const current = await trx
                .selectFrom("app_alias")
                .select([...CUSTOM_DOMAIN_COLUMNS])
                .where("id", "=", domainId)
                .where("kind", "=", "custom")
                .forUpdate()
                .executeTakeFirstOrThrow();
            if (current.state === "withdrawn") {
                throw new ServiceError("conflict", "This custom domain is withdrawn.");
            }
            if (current.verificationState === "verified") {
                return current;
            }
            const prior = await trx
                .selectFrom("app_alias")
                .select((eb) => eb.fn.max<string>("reserved_generation").as("maxGeneration"))
                .where("kind", "=", "custom")
                .where("hostname", "=", current.hostname)
                .where("id", "<>", domainId)
                .executeTakeFirst();
            const floor = prior?.maxGeneration ? BigInt(prior.maxGeneration) : 0n;
            const currentGen = BigInt(String(current.reservedGeneration));
            const nextFloor = floor > currentGen ? floor : currentGen;

            await trx
                .updateTable("app_alias")
                .set({
                    verification_state: "verified",
                    verified_at: databaseNow,
                    reserved_generation: nextFloor.toString(),
                    updated_at: databaseNow,
                })
                .where("id", "=", domainId)
                .executeTakeFirstOrThrow();

            await recordAudit(trx, {
                actor: principal,
                action: "custom-domain.verified",
                targetType: "alias",
                targetId: domainId,
                organizationId,
                detail: current.hostname,
            });

            return trx
                .selectFrom("app_alias")
                .select([...CUSTOM_DOMAIN_COLUMNS])
                .where("id", "=", domainId)
                .executeTakeFirstOrThrow();
        });
        return {
            domain: shape(updated, config),
            verified: true,
            detail: dnsResult.reason,
        };
    } catch (error) {
        if (isUniqueViolation(error)) {
            throw new ServiceError(
                "conflict",
                "This custom domain is already verified and active on another app.",
            );
        }
        throw error;
    }
}

const customDomainsSpec = (organizationId: string, appId: string): PageSpec => ({
    route: `custom-domains:${appId}`,
    organizationId,
    keys: [
        { ref: "app_alias.created_at", type: "timestamptz" },
        { ref: "app_alias.id", type: "uuid" },
    ],
});

async function requireVisibleApp(
    db: Db,
    organizationId: string,
    appId: string,
    restrictTo?: string[] | null,
) {
    if (!isUuid(appId)) throw new ServiceError("not-found", "App not found.");
    const app = await db
        .selectFrom("app")
        .select("project_id")
        .where("id", "=", appId)
        .where("organization_id", "=", organizationId)
        .where("state", "<>", "deleted")
        .executeTakeFirst();
    if (!app || !visible(restrictTo, app.project_id)) {
        throw new ServiceError("not-found", "App not found.");
    }
}

const customDomainsQuery = (db: Db, organizationId: string, appId: string) =>
    db
        .selectFrom("app_alias")
        .select([...CUSTOM_DOMAIN_COLUMNS])
        .where("app_alias.app_id", "=", appId)
        .where("app_alias.organization_id", "=", organizationId)
        .where("app_alias.kind", "=", "custom");

export async function listCustomDomains(
    db: Db,
    principal: Principal,
    organizationId: string,
    appId: string,
    config?: Pick<CustomDomainConfig, "cnameTarget" | "apexIpv4">,
    restrictTo?: string[] | null,
): Promise<CustomDomain[]> {
    await requireMembership(db, principal, organizationId, "app:read");
    await requireVisibleApp(db, organizationId, appId, restrictTo);
    const rows = await orderedRows(
        customDomainsQuery(db, organizationId, appId),
        customDomainsSpec(organizationId, appId),
    );
    return rows.map((row) => shape(row, config));
}

export async function listCustomDomainsPage(
    db: Db,
    principal: Principal,
    organizationId: string,
    appId: string,
    page: PageRequest,
    config?: Pick<CustomDomainConfig, "cnameTarget" | "apexIpv4">,
    restrictTo?: string[] | null,
) {
    await requireMembership(db, principal, organizationId, "app:read");
    await requireVisibleApp(db, organizationId, appId, restrictTo);
    const result = await pageRows(
        customDomainsQuery(db, organizationId, appId),
        customDomainsSpec(organizationId, appId),
        page,
    );
    return { ...result, items: result.items.map((row) => shape(row, config)) };
}

export async function getCustomDomain(
    db: Db,
    principal: Principal,
    organizationId: string,
    domainId: string,
    config?: Pick<CustomDomainConfig, "cnameTarget" | "apexIpv4">,
    restrictTo?: string[] | null,
): Promise<CustomDomain> {
    await requireMembership(db, principal, organizationId, "app:read");
    if (!isUuid(domainId)) throw new ServiceError("not-found", "Custom domain not found.");
    const row = await db
        .selectFrom("app_alias")
        .innerJoin("app", "app.id", "app_alias.app_id")
        .select([...CUSTOM_DOMAIN_COLUMNS, "app.project_id as projectId"])
        .where("app_alias.id", "=", domainId)
        .where("app_alias.organization_id", "=", organizationId)
        .where("app_alias.kind", "=", "custom")
        .where("app.state", "<>", "deleted")
        .executeTakeFirst();
    if (!row || !visible(restrictTo, row.projectId)) {
        throw new ServiceError("not-found", "Custom domain not found.");
    }
    return shape(row, config);
}

// Withdraws a custom domain. Unbound (never-promoted) custom domains transition directly to
// `withdrawn` and immediately release their hostname claim; bound custom domains queue a
// generation-checked router withdrawal operation just like generated aliases.
export async function withdrawCustomDomain(
    db: Db,
    principal: Principal,
    organizationId: string,
    domainId: string,
    input: unknown,
    idempotencyKey: string | undefined,
    deps: CustomDomainDeps,
    restrictTo?: string[] | null,
): Promise<WithdrawCustomDomainResponse> {
    await requireMembership(db, principal, organizationId, "app:alias:manage");
    const config = requireCustomDomainsOn(deps);
    if (!isUuid(domainId)) throw new ServiceError("not-found", "Custom domain not found.");
    const parsedInput = input !== undefined ? parseInput(withdrawAliasSchema, input) : null;

    return withModelMutation(db, deps.dataDir, async (trx) => {
        await requireMembership(trx, principal, organizationId, "app:alias:manage");
        const found = await trx
            .selectFrom("app_alias")
            .innerJoin("app", "app.id", "app_alias.app_id")
            .select(["app_alias.app_id as appId", "app.project_id as projectId"])
            .where("app_alias.id", "=", domainId)
            .where("app_alias.organization_id", "=", organizationId)
            .where("app_alias.kind", "=", "custom")
            .where("app.state", "<>", "deleted")
            .executeTakeFirst();
        if (!found || !visible(restrictTo, found.projectId)) {
            throw new ServiceError("not-found", "Custom domain not found.");
        }
        const app = await trx
            .selectFrom("app")
            .select(["id", "state"])
            .where("id", "=", found.appId)
            .where("state", "<>", "deleted")
            .forUpdate()
            .executeTakeFirst();
        if (!app) {
            throw new ServiceError("not-found", "Custom domain not found.");
        }
        const alias = await trx
            .selectFrom("app_alias")
            .select([...CUSTOM_DOMAIN_COLUMNS])
            .where("id", "=", domainId)
            .forUpdate()
            .executeTakeFirstOrThrow();

        // Check idempotent replay before state/generation checks so a retried withdrawal whose
        // first response was lost still returns its recorded operation.
        if (
            idempotencyKey &&
            idempotencyKey.length <= 128 &&
            /^[\x21-\x7e]+$/.test(idempotencyKey)
        ) {
            const existing = await trx
                .selectFrom("promotion_operation")
                .select([
                    "id",
                    "alias_id as aliasId",
                    "action",
                    "status",
                    "generation",
                    "expected_generation as expectedGeneration",
                    "previous_target_deployment_id as previousTargetDeploymentId",
                    "desired_target_deployment_id as desiredTargetDeploymentId",
                    "supersedes_operation_id as supersedesOperationId",
                    "superseded_by_operation_id as supersededByOperationId",
                    "failure_code as failureCode",
                    "created_at as createdAt",
                    "finished_at as finishedAt",
                ])
                .where("alias_id", "=", domainId)
                .where("idempotency_key", "=", idempotencyKey)
                .where("requested_by", "=", principal.userId)
                .executeTakeFirst();
            if (existing) {
                if (
                    existing.action !== "withdraw" ||
                    (parsedInput &&
                        String(existing.expectedGeneration) !== parsedInput.expectedGeneration)
                ) {
                    throw new ServiceError(
                        "conflict",
                        "That Idempotency-Key was used for a different request.",
                    );
                }
                return {
                    mode: "operation",
                    operation: {
                        ...existing,
                        generation: String(existing.generation),
                        expectedGeneration: String(existing.expectedGeneration),
                        createdAt: existing.createdAt.toISOString(),
                        finishedAt: existing.finishedAt ? existing.finishedAt.toISOString() : null,
                    },
                };
            }
        }

        if (app.state !== "active") {
            throw new ServiceError("not-found", "Custom domain not found.");
        }
        if (alias.state === "withdrawn") {
            throw new ServiceError("conflict", "This custom domain is already withdrawn.");
        }
        if (parsedInput && String(alias.reservedGeneration) !== parsedInput.expectedGeneration) {
            throw new ServiceError(
                "conflict",
                "The custom domain changed since you read it; read it again.",
            );
        }

        if (alias.state === "unbound") {
            await trx
                .updateTable("app_alias")
                .set({
                    state: "withdrawn",
                    tls_status: "none",
                    tls_error: null,
                    tls_updated_at: databaseNow,
                    updated_at: databaseNow,
                })
                .where("id", "=", domainId)
                .executeTakeFirstOrThrow();
            await recordAudit(trx, {
                actor: principal,
                action: "custom-domain.withdrawn",
                targetType: "alias",
                targetId: domainId,
                organizationId,
                detail: alias.hostname,
            });
            const updated = await trx
                .selectFrom("app_alias")
                .select([...CUSTOM_DOMAIN_COLUMNS])
                .where("id", "=", domainId)
                .executeTakeFirstOrThrow();
            return { mode: "immediate", domain: shape(updated, config) };
        }

        if (alias.state !== "bound") {
            throw new ServiceError(
                "conflict",
                "This custom domain has an operation in progress or needing reconciliation.",
            );
        }
        if (
            !idempotencyKey ||
            idempotencyKey.length > 128 ||
            !/^[\x21-\x7e]+$/.test(idempotencyKey)
        ) {
            throw new ServiceError(
                "invalid",
                "An Idempotency-Key of 1 to 128 printable characters is required to withdraw a bound custom domain.",
            );
        }
        const expected = parsedInput?.expectedGeneration ?? String(alias.reservedGeneration);

        const operationId = await reservePromotionOperation(
            trx,
            principal,
            organizationId,
            found.appId,
            domainId,
            {
                reserved_generation: String(alias.reservedGeneration),
                target_deployment_id: alias.targetDeploymentId,
            },
            {
                action: "withdraw",
                target: null,
                expected,
                key: idempotencyKey,
            },
        );
        const op = await trx
            .selectFrom("promotion_operation")
            .select([
                "id",
                "alias_id as aliasId",
                "action",
                "status",
                "generation",
                "expected_generation as expectedGeneration",
                "previous_target_deployment_id as previousTargetDeploymentId",
                "desired_target_deployment_id as desiredTargetDeploymentId",
                "supersedes_operation_id as supersedesOperationId",
                "superseded_by_operation_id as supersededByOperationId",
                "failure_code as failureCode",
                "created_at as createdAt",
                "finished_at as finishedAt",
            ])
            .where("id", "=", operationId)
            .executeTakeFirstOrThrow();
        return {
            mode: "operation",
            operation: {
                ...op,
                generation: String(op.generation),
                expectedGeneration: String(op.expectedGeneration),
                createdAt: op.createdAt.toISOString(),
                finishedAt: op.finishedAt ? op.finishedAt.toISOString() : null,
            },
        };
    });
}

export async function updateCustomDomainTlsStatus(
    db: Db,
    domainId: string,
    tlsStatus: CustomDomain["tlsStatus"],
    tlsError: string | null = null,
) {
    await db
        .updateTable("app_alias")
        .set({
            tls_status: tlsStatus,
            tls_error: tlsError ? tlsError.slice(0, 500) : null,
            tls_updated_at: databaseNow,
            updated_at: databaseNow,
        })
        .where("id", "=", domainId)
        .where("kind", "=", "custom")
        .executeTakeFirst();
}
