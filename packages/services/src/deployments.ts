import { randomUuid as randomUUID } from "./crypto";
import { createDeploymentSchema, parseDuration } from "@launchpad-kit/contracts";
import type { Database } from "@launchpad-kit/database";
import { type Kysely, sql } from "kysely";
import { lockOrganizationQuota, requireDeploymentsOn, type AppDeps } from "./apps";
import type { Principal } from "./authorization";
import { appendDeploymentEvent } from "./deployment-claims";
import { withModelMutation } from "./deployment-recovery";
import { isUniqueViolation, ServiceError } from "./errors";
import { allocateHostname } from "./hostname-template";
import { opaqueId } from "./ids";
import { parseInput, recordAudit, requireMembership } from "./organizations";
import { orderedRows, pageRows, type PageRequest, type PageSpec } from "./pagination";
import { isDeploymentPinned } from "./pins";
import { resolveEffectiveSettings } from "./settings";

type Db = Kysely<Database>;

const FINISHED = ["succeeded", "failed", "cancelled"] as const;
const MAX_EVICTIONS_PER_DEPLOY = 5;

const visible = (restrictTo: string[] | null | undefined, projectId: string) =>
    !restrictTo || restrictTo.includes(projectId);

const UNFINISHED = [
    "queued",
    "preparing",
    "building",
    "deploying",
    "verifying",
    "reconciliation-needed",
] as const;

const SUMMARY = [
    "deployment.id",
    "deployment.app_id as appId",
    "deployment.status",
    "deployment.desired_state as desiredState",
    "deployment.hostname",
    "deployment.spa",
    "deployment.created_at as createdAt",
    "deployment.finished_at as finishedAt",
    "deployment.preview_expires_at as expiresAt",
    "deployment.failure_code as failureCode",
    "deployment.failure_message as failureMessage",
] as const;

// Allocates a Dokku name the shared registry does not hold. Never reuses or truncates.
async function allocateAppName(trx: Db): Promise<string> {
    for (let attempt = 0; attempt < 5; attempt++) {
        const name = `lp-${opaqueId(10)}`;
        const taken = await trx
            .selectFrom("app_name_reservation")
            .select("app_name")
            .where("app_name", "=", name)
            .executeTakeFirst();
        if (!taken) return name;
    }
    throw new ServiceError("conflict", "A free app name could not be allocated; try again.");
}

// Queues one deployment. Nothing executes it here: a worker claims it later. Everything that must
// agree commits together: the deployment, both permanent reservations and its first event.
export async function createDeployment(
    db: Db,
    principal: Principal,
    organizationId: string,
    appId: string,
    input: unknown,
    deps: AppDeps,
    restrictTo?: string[] | null,
) {
    await requireMembership(db, principal, organizationId, "app:deploy");
    const config = requireDeploymentsOn(deps.settings);
    const data = parseInput(createDeploymentSchema, input);
    try {
        return await withModelMutation(db, deps.dataDir, async (trx) => {
            // Quota lock first, then the app row; no network I/O inside this transaction.
            await lockOrganizationQuota(trx, organizationId);
            await requireMembership(trx, principal, organizationId, "app:deploy");
            const app = await trx
                .selectFrom("app")
                .select(["id", "slug", "project_id"])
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
                [
                    "deployments.maxPerApp",
                    "deployments.maxPerOrg",
                    "deployments.autoEvictOnMax",
                    "deployments.defaultTtlSeconds",
                    "deployments.maxTtlSeconds",
                ],
                {
                    env: {
                        LAUNCHPAD_MAX_DEPLOYMENTS_PER_APP: String(config.maxDeploymentsPerApp),
                        LAUNCHPAD_MAX_DEPLOYMENTS: String(config.maxDeployments),
                        LAUNCHPAD_DEFAULT_TTL: String(config.defaultTtlSeconds),
                        LAUNCHPAD_MAX_TTL: String(config.maxTtlSeconds),
                        ...deps.runtimeSettingsEnv,
                    },
                    policyProviders: deps.settingPolicyProviders,
                },
            );
            const effectiveMaxTtl = resolved["deployments.maxTtlSeconds"];
            const effectiveDefaultTtl = Math.min(
                resolved["deployments.defaultTtlSeconds"],
                effectiveMaxTtl,
            );
            let ttlSeconds = effectiveDefaultTtl;
            if (data.ttl !== undefined) {
                const requested = parseDuration(data.ttl)!;
                if (requested > effectiveMaxTtl) {
                    throw new ServiceError("invalid", "ttl is longer than this instance allows.");
                }
                ttlSeconds = requested;
            }
            const artifact = await trx
                .selectFrom("artifact")
                .select("id")
                .where("id", "=", data.artifactId)
                .where("organization_id", "=", organizationId)
                .where("collected_at", "is", null)
                // Held to commit: collection locks candidates FOR UPDATE SKIP LOCKED and re-judges
                // them, so it skips an artifact this deployment holds (and so cannot collect it),
                // or has already collected the row, which this lookup then rejects.
                .forShare()
                .executeTakeFirst();
            if (!artifact) throw new ServiceError("not-found", "Artifact not found.");
            if (restrictTo) {
                // Artifacts carry no project of their own: a restricted key may use only one that
                // was uploaded through this app's project, whoever created it.
                const provenance = await trx
                    .selectFrom("artifact_project")
                    .select("artifact_id")
                    .where("artifact_id", "=", artifact.id)
                    .where("project_id", "=", app.project_id)
                    .executeTakeFirst();
                if (!provenance) throw new ServiceError("not-found", "Artifact not found.");
            }
            const unfinished = await trx
                .selectFrom("deployment")
                .select("id")
                .where("app_id", "=", appId)
                .where("status", "in", [...UNFINISHED])
                .executeTakeFirst();
            if (unfinished) {
                throw new ServiceError(
                    "conflict",
                    "This app already has a deployment in progress.",
                );
            }
            const effectiveMaxPerApp = resolved["deployments.maxPerApp"];
            const effectiveMaxPerOrg = resolved["deployments.maxPerOrg"];
            const autoEvict = resolved["deployments.autoEvictOnMax"];

            if (!autoEvict) {
                const count = async (column: "app_id" | "organization_id", value: string) =>
                    Number(
                        (
                            await trx
                                .selectFrom("deployment")
                                .select((eb) => eb.fn.countAll<string>().as("n"))
                                .where(column, "=", value)
                                .where("desired_state", "<>", "deleted")
                                .executeTakeFirstOrThrow()
                        ).n,
                    );
                if ((await count("app_id", appId)) >= effectiveMaxPerApp) {
                    throw new ServiceError("conflict", "This app has too many deployments.");
                }
                if ((await count("organization_id", organizationId)) >= effectiveMaxPerOrg) {
                    throw new ServiceError(
                        "conflict",
                        "This organization has too many deployments.",
                    );
                }
            } else {
                const countByState = async (
                    column: "app_id" | "organization_id",
                    value: string,
                    state: "active" | "deleting",
                ) =>
                    Number(
                        (
                            await trx
                                .selectFrom("deployment")
                                .select((eb) => eb.fn.countAll<string>().as("n"))
                                .where(column, "=", value)
                                .where("desired_state", "=", state)
                                .executeTakeFirstOrThrow()
                        ).n,
                    );

                const appActiveCount = await countByState("app_id", appId, "active");
                const orgActiveCount = await countByState(
                    "organization_id",
                    organizationId,
                    "active",
                );
                const neededEvictions = Math.max(0, appActiveCount - effectiveMaxPerApp + 1);

                if (neededEvictions === 0) {
                    if (orgActiveCount >= effectiveMaxPerOrg) {
                        throw new ServiceError(
                            "conflict",
                            "This organization has too many deployments.",
                        );
                    }
                } else {
                    if (neededEvictions > MAX_EVICTIONS_PER_DEPLOY) {
                        throw new ServiceError(
                            "conflict",
                            "This app exceeds its active deployment limit by more than the per-request eviction cap.",
                        );
                    }
                    const appDeletingCount = await countByState("app_id", appId, "deleting");
                    const orgDeletingCount = await countByState(
                        "organization_id",
                        organizationId,
                        "deleting",
                    );
                    const appDeletingBacklogCap = Math.max(effectiveMaxPerApp, 20);
                    const orgDeletingBacklogCap = Math.max(effectiveMaxPerOrg, 100);
                    if (
                        appDeletingCount + neededEvictions > appDeletingBacklogCap ||
                        orgDeletingCount + neededEvictions > orgDeletingBacklogCap
                    ) {
                        throw new ServiceError(
                            "conflict",
                            "Too many deployments are pending deletion; wait for cleanup to complete.",
                        );
                    }

                    const candidates = await trx
                        .selectFrom("deployment")
                        .select(["id"])
                        .where("app_id", "=", appId)
                        .where("desired_state", "=", "active")
                        .where("status", "in", [...FINISHED])
                        .orderBy("created_at", "asc")
                        .orderBy("id", "asc")
                        .forUpdate()
                        .skipLocked()
                        .execute();

                    const toEvict: string[] = [];
                    for (const candidate of candidates) {
                        if (toEvict.length >= neededEvictions) break;
                        if (await isDeploymentPinned(trx, candidate.id)) continue;
                        toEvict.push(candidate.id);
                    }

                    if (toEvict.length < neededEvictions) {
                        throw new ServiceError(
                            "conflict",
                            "This app has reached its active deployment limit and existing deployments are pinned.",
                        );
                    }

                    if (orgActiveCount - toEvict.length >= effectiveMaxPerOrg) {
                        throw new ServiceError(
                            "conflict",
                            "This organization has too many deployments.",
                        );
                    }

                    for (const evictedId of toEvict) {
                        await trx
                            .updateTable("deployment")
                            .set({ desired_state: "deleting", updated_at: sql`now()` })
                            .where("id", "=", evictedId)
                            .execute();
                        await trx
                            .insertInto("deployment_deletion_operation")
                            .values({
                                organization_id: organizationId,
                                app_id: appId,
                                deployment_id: evictedId,
                                reason: "evicted",
                                requested_by: principal.userId,
                            })
                            .execute();
                        await appendDeploymentEvent(
                            trx,
                            { id: evictedId, organization_id: organizationId },
                            "deleting",
                            "info",
                            "Queued for deletion (auto-evicted at deployment limit).",
                        );
                        await recordAudit(trx, {
                            actor: principal,
                            action: "deployment.eviction-queued",
                            targetType: "deployment",
                            targetId: evictedId,
                            organizationId,
                        });
                    }
                }
            }

            const id = randomUUID();
            const { hostname } = await allocateHostname({
                template: config.deploymentTemplate,
                slug: app.slug,
                isTaken: async (name) =>
                    !!(await trx
                        .selectFrom("hostname_reservation")
                        .select("hostname")
                        .where("hostname", "=", name)
                        .executeTakeFirst()),
            });
            const appName = await allocateAppName(trx);
            const deployment = await trx
                .insertInto("deployment")
                .values({
                    id,
                    organization_id: organizationId,
                    app_id: appId,
                    artifact_id: artifact.id,
                    spa: data.spa ?? false,
                    app_name: appName,
                    hostname,
                    requested_by: principal.userId,
                    preview_expires_at: sql<Date>`clock_timestamp() + make_interval(secs => ${ttlSeconds})`,
                })
                .returning(["id"])
                .executeTakeFirstOrThrow();
            if (data.units) {
                for (const [unitName, unitSpec] of Object.entries(data.units)) {
                    const unitArtifactId =
                        unitSpec.runtime === "container"
                            ? null
                            : (unitSpec.artifactId ?? artifact.id);
                    if (unitArtifactId !== null && unitArtifactId !== artifact.id) {
                        const unitArtifact = await trx
                            .selectFrom("artifact")
                            .select("id")
                            .where("id", "=", unitArtifactId)
                            .where("organization_id", "=", organizationId)
                            .where("collected_at", "is", null)
                            .forShare()
                            .executeTakeFirst();
                        if (!unitArtifact) {
                            throw new ServiceError("not-found", "Artifact not found.");
                        }
                        if (restrictTo) {
                            const prov = await trx
                                .selectFrom("artifact_project")
                                .select("artifact_id")
                                .where("artifact_id", "=", unitArtifact.id)
                                .where("project_id", "=", app.project_id)
                                .executeTakeFirst();
                            if (!prov) throw new ServiceError("not-found", "Artifact not found.");
                        }
                    }
                    await trx
                        .insertInto("deployment_unit")
                        .values({
                            organization_id: organizationId,
                            deployment_id: id,
                            name: unitName,
                            runtime: unitSpec.runtime,
                            artifact_id: unitArtifactId,
                            spec: sql`${JSON.stringify(unitSpec)}::jsonb`,
                            status: "pending",
                        })
                        .execute();
                }
            }
            await trx
                .insertInto("hostname_reservation")
                .values({
                    hostname,
                    owner_kind: "deployment",
                    owner_id: id,
                    organization_id: organizationId,
                })
                .execute();
            await trx
                .insertInto("app_name_reservation")
                .values({
                    app_name: appName,
                    owner_kind: "deployment",
                    owner_id: id,
                    organization_id: organizationId,
                })
                .execute();
            await trx
                .insertInto("app_deployment_event")
                .values({
                    organization_id: organizationId,
                    deployment_id: id,
                    seq: 1,
                    phase: "queued",
                    message: "Queued.",
                })
                .execute();
            await recordAudit(trx, {
                actor: principal,
                action: "deployment.created",
                targetType: "deployment",
                targetId: id,
                organizationId,
            });
            return trx
                .selectFrom("deployment")
                .select([...SUMMARY])
                .where("deployment.id", "=", deployment.id)
                .executeTakeFirstOrThrow();
        });
    } catch (error) {
        // The app lock serializes requests for one app, so a unique violation here is a hostname
        // or Dokku-name collision with another organization's concurrent request.
        if (isUniqueViolation(error)) {
            throw new ServiceError("conflict", "The deployment could not be queued; try again.");
        }
        throw error;
    }
}

async function visibleDeployment(
    db: Db,
    organizationId: string,
    deploymentId: string,
    restrictTo?: string[] | null,
) {
    const row = await db
        .selectFrom("deployment")
        .innerJoin("app", "app.id", "deployment.app_id")
        .select([...SUMMARY, "app.project_id as projectId"])
        .where("deployment.id", "=", deploymentId)
        .where("deployment.organization_id", "=", organizationId)
        .where("app.state", "<>", "deleted")
        .executeTakeFirst();
    if (!row || !visible(restrictTo, row.projectId)) {
        throw new ServiceError("not-found", "Deployment not found.");
    }
    return row;
}

export async function getDeployment(
    db: Db,
    principal: Principal,
    organizationId: string,
    deploymentId: string,
    restrictTo?: string[] | null,
) {
    await requireMembership(db, principal, organizationId, "app:read");
    const { projectId: _projectId, ...deployment } = await visibleDeployment(
        db,
        organizationId,
        deploymentId,
        restrictTo,
    );
    return deployment;
}

const deploymentsSpec = (organizationId: string, appId: string): PageSpec => ({
    route: `deployments:${appId}`,
    organizationId,
    keys: [
        { ref: "deployment.created_at", type: "timestamptz", desc: true },
        { ref: "deployment.id", type: "uuid" },
    ],
});

async function requireVisibleApp(
    db: Db,
    organizationId: string,
    appId: string,
    restrictTo?: string[] | null,
) {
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

const deploymentsQuery = (db: Db, organizationId: string, appId: string) =>
    db
        .selectFrom("deployment")
        .select([...SUMMARY])
        .where("deployment.app_id", "=", appId)
        .where("deployment.organization_id", "=", organizationId);

export async function listDeployments(
    db: Db,
    principal: Principal,
    organizationId: string,
    appId: string,
    restrictTo?: string[] | null,
) {
    await requireMembership(db, principal, organizationId, "app:read");
    await requireVisibleApp(db, organizationId, appId, restrictTo);
    return orderedRows(
        deploymentsQuery(db, organizationId, appId),
        deploymentsSpec(organizationId, appId),
    );
}

export async function listDeploymentsPage(
    db: Db,
    principal: Principal,
    organizationId: string,
    appId: string,
    page: PageRequest,
    restrictTo?: string[] | null,
) {
    await requireMembership(db, principal, organizationId, "app:read");
    await requireVisibleApp(db, organizationId, appId, restrictTo);
    return pageRows(
        deploymentsQuery(db, organizationId, appId),
        deploymentsSpec(organizationId, appId),
        page,
    );
}

// Events in order, after `afterSeq`, at most `limit` (default 100, at most 500). `more` is true
// when at least one further event exists, found by reading one row past the limit.
export async function listDeploymentEventsPage(
    db: Db,
    principal: Principal,
    organizationId: string,
    deploymentId: string,
    options: { afterSeq?: number; limit?: number } = {},
    restrictTo?: string[] | null,
) {
    await requireMembership(db, principal, organizationId, "app:read");
    await visibleDeployment(db, organizationId, deploymentId, restrictTo);
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
    const rows = await db
        .selectFrom("app_deployment_event")
        .select(["seq", "phase", "level", "message", "created_at as createdAt"])
        .where("deployment_id", "=", deploymentId)
        .where("organization_id", "=", organizationId)
        .where("seq", ">", options.afterSeq ?? 0)
        .orderBy("seq")
        .limit(limit + 1)
        .execute();
    return { events: rows.slice(0, limit), more: rows.length > limit };
}

export async function listDeploymentEvents(
    db: Db,
    principal: Principal,
    organizationId: string,
    deploymentId: string,
    options: { afterSeq?: number; limit?: number } = {},
    restrictTo?: string[] | null,
) {
    const { events } = await listDeploymentEventsPage(
        db,
        principal,
        organizationId,
        deploymentId,
        options,
        restrictTo,
    );
    return events;
}
