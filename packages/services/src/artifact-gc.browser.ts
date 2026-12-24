import {
    type DeploymentArtifactsDeletion,
    type GcResult,
    parseDuration,
    triggerGcSchema,
} from "@launchpad-kit/contracts";
import type { ArtifactTable, Database } from "@launchpad-kit/database";
import { type Kysely, type SelectQueryBuilder, sql } from "kysely";
import { DEFAULT_ARTIFACT_RETENTION_SECONDS, type GcDefaults } from "./app-routing-config";
import { requireDeploymentsOn, type AppDeps } from "./apps";
import type { Principal } from "./authorization";
import { assertModelMutationsReady, withModelMutation } from "./deployment-recovery.browser";
import { enqueueExpiredDeployments } from "./deployment-retention";
import { ServiceError } from "./errors";
import { isUuid } from "./ids";
import { recordAudit, requireMembership } from "./organizations";
import { resolveEffectiveSettings } from "./settings";

type Db = Kysely<Database>;

const UNFINISHED = [
    "queued",
    "preparing",
    "building",
    "deploying",
    "verifying",
    "reconciliation-needed",
] as const;

export const COLLECT_BATCH = 50;

function eligible<O>(
    query: SelectQueryBuilder<Database & { a: ArtifactTable }, "a", O>,
    retentionSeconds: number,
): SelectQueryBuilder<Database & { a: ArtifactTable }, "a", O> {
    return query
        .where("a.collected_at", "is", null)
        .where(
            "a.created_at",
            "<",
            sql<Date>`clock_timestamp() - ${retentionSeconds} * interval '1 second'`,
        )
        .where(({ not, exists, selectFrom }) =>
            not(
                exists(
                    selectFrom("deployment as d")
                        .select("d.id")
                        .whereRef("d.artifact_id", "=", "a.id")
                        .whereRef("d.organization_id", "=", "a.organization_id")
                        .where((eb) =>
                            eb.or([
                                eb("d.desired_state", "<>", "deleted"),
                                eb("d.status", "in", [...UNFINISHED]),
                                eb(
                                    "d.deleted_at",
                                    ">",
                                    sql<Date>`clock_timestamp() - ${retentionSeconds} * interval '1 second'`,
                                ),
                            ]),
                        ),
                ),
            ),
        )
        .where(({ not, exists, selectFrom }) =>
            not(
                exists(
                    selectFrom("deployment_unit as u")
                        .innerJoin("deployment as d", (join) =>
                            join
                                .onRef("d.id", "=", "u.deployment_id")
                                .onRef("d.organization_id", "=", "u.organization_id"),
                        )
                        .select("u.id")
                        .whereRef("u.artifact_id", "=", "a.id")
                        .whereRef("u.organization_id", "=", "a.organization_id")
                        .where((eb) =>
                            eb.or([
                                eb("d.desired_state", "<>", "deleted"),
                                eb("d.status", "in", [...UNFINISHED]),
                                eb(
                                    "d.deleted_at",
                                    ">",
                                    sql<Date>`clock_timestamp() - ${retentionSeconds} * interval '1 second'`,
                                ),
                            ]),
                        ),
                ),
            ),
        );
}

function unreferencedByLiveDeployment<O>(
    query: SelectQueryBuilder<Database & { a: ArtifactTable }, "a", O>,
): SelectQueryBuilder<Database & { a: ArtifactTable }, "a", O> {
    return query
        .where("a.collected_at", "is", null)
        .where(({ not, exists, selectFrom }) =>
            not(
                exists(
                    selectFrom("deployment as d")
                        .select("d.id")
                        .whereRef("d.artifact_id", "=", "a.id")
                        .whereRef("d.organization_id", "=", "a.organization_id")
                        .where((eb) =>
                            eb.or([
                                eb("d.desired_state", "<>", "deleted"),
                                eb("d.status", "in", [...UNFINISHED]),
                            ]),
                        ),
                ),
            ),
        )
        .where(({ not, exists, selectFrom }) =>
            not(
                exists(
                    selectFrom("deployment_unit as u")
                        .innerJoin("deployment as d", (join) =>
                            join
                                .onRef("d.id", "=", "u.deployment_id")
                                .onRef("d.organization_id", "=", "u.organization_id"),
                        )
                        .select("u.id")
                        .whereRef("u.artifact_id", "=", "a.id")
                        .whereRef("u.organization_id", "=", "a.organization_id")
                        .where((eb) =>
                            eb.or([
                                eb("d.desired_state", "<>", "deleted"),
                                eb("d.status", "in", [...UNFINISHED]),
                            ]),
                        ),
                ),
            ),
        );
}

export async function deleteDeletedDeploymentArtifacts(
    db: Db,
    principal: Principal,
    organizationId: string,
    deploymentId: string,
    deps: AppDeps,
    restrictTo?: string[] | null,
): Promise<DeploymentArtifactsDeletion> {
    await requireMembership(db, principal, organizationId, "app:delete");
    requireDeploymentsOn(deps.settings);
    if (!isUuid(deploymentId)) throw new ServiceError("not-found", "Deployment not found.");
    await assertModelMutationsReady(db, deps.dataDir);

    const deployment = await db
        .selectFrom("deployment")
        .innerJoin("app", (join) =>
            join
                .onRef("app.id", "=", "deployment.app_id")
                .onRef("app.organization_id", "=", "deployment.organization_id"),
        )
        .select([
            "deployment.id",
            "deployment.desired_state",
            "deployment.artifact_id",
            "app.project_id",
        ])
        .where("deployment.id", "=", deploymentId)
        .where("deployment.organization_id", "=", organizationId)
        .executeTakeFirst();
    if (!deployment || (restrictTo && !restrictTo.includes(deployment.project_id))) {
        throw new ServiceError("not-found", "Deployment not found.");
    }
    if (deployment.desired_state !== "deleted") {
        throw new ServiceError(
            "conflict",
            "Only artifacts of a deleted deployment can be deleted on demand.",
        );
    }

    const unitRows = await db
        .selectFrom("deployment_unit")
        .select("artifact_id")
        .where("deployment_id", "=", deploymentId)
        .where("organization_id", "=", organizationId)
        .where("artifact_id", "is not", null)
        .execute();

    const artifactIds = new Set<string>();
    if (deployment.artifact_id) artifactIds.add(deployment.artifact_id);
    for (const row of unitRows) {
        if (row.artifact_id) artifactIds.add(row.artifact_id);
    }

    const collected: string[] = [];
    const skipped: string[] = [];

    for (const artifactId of artifactIds) {
        const outcome = await withModelMutation(db, deps.dataDir, async (trx) => {
            await requireMembership(trx, principal, organizationId, "app:delete");
            const artifact = await trx
                .selectFrom("artifact")
                .select(["id", "storage_key", "collected_at"])
                .where("id", "=", artifactId)
                .where("organization_id", "=", organizationId)
                .forUpdate()
                .executeTakeFirst();
            if (!artifact || artifact.collected_at !== null) return "already-gone" as const;

            const canCollect = await unreferencedByLiveDeployment(
                trx.selectFrom("artifact as a").select("a.id"),
            )
                .where("a.id", "=", artifactId)
                .executeTakeFirst();
            if (!canCollect) return "skipped" as const;

            const sharedWithOtherProject = await trx
                .selectFrom("artifact_project")
                .select("project_id")
                .where("artifact_id", "=", artifactId)
                .where("organization_id", "=", organizationId)
                .where("project_id", "<>", deployment.project_id)
                .executeTakeFirst();
            if (sharedWithOtherProject) return "skipped" as const;

            await trx
                .updateTable("artifact")
                .set({ collected_at: sql<Date>`now()` })
                .where("id", "=", artifactId)
                .execute();
            await recordAudit(trx, {
                actor: principal,
                action: "artifact.collected",
                targetType: "artifact",
                targetId: artifactId,
                organizationId,
                detail: JSON.stringify({ deploymentId, reason: "manual" }),
            });
            return "collected" as const;
        });
        if (outcome === "collected") collected.push(artifactId);
        else if (outcome === "skipped") skipped.push(artifactId);
    }

    return { deploymentId, collected, skipped };
}

export interface GcDeps extends AppDeps {
    defaults?: GcDefaults;
}

function parseGcDurationSeconds(raw: string | undefined, fallback: number): number {
    if (raw === undefined) return fallback;
    if (raw === "0s") return 0;
    const parsed = parseDuration(raw);
    if (parsed === null) {
        throw new ServiceError("invalid", `Invalid duration: ${raw}`);
    }
    return parsed;
}

export async function runGarbageCollection(
    db: Db,
    principal: Principal,
    rawInput: unknown,
    deps: GcDeps,
): Promise<GcResult> {
    if (principal.instanceRole !== "operator") {
        throw new ServiceError("forbidden", "This action requires the instance operator role.");
    }
    requireDeploymentsOn(deps.settings);
    const parsed = triggerGcSchema.safeParse(rawInput ?? {});
    if (!parsed.success) {
        throw new ServiceError("invalid", parsed.error.issues[0]?.message ?? "Invalid input.");
    }
    await assertModelMutationsReady(db, deps.dataDir);

    const defaults = deps.defaults ?? {
        rollbackRetentionSeconds: DEFAULT_ARTIFACT_RETENTION_SECONDS,
        artifactRetentionSeconds: DEFAULT_ARTIFACT_RETENTION_SECONDS,
    };
    const resolvedRetention = await resolveEffectiveSettings(
        db,
        { level: "global" },
        ["retention.rollbackSeconds", "retention.artifactSeconds"],
        {
            env: {
                LAUNCHPAD_ROLLBACK_RETENTION: String(defaults.rollbackRetentionSeconds),
                LAUNCHPAD_ARTIFACT_RETENTION: String(defaults.artifactRetentionSeconds),
                ...deps.runtimeSettingsEnv,
            },
            policyProviders: deps.settingPolicyProviders,
        },
    );
    const artifactRetentionSeconds = parseGcDurationSeconds(
        parsed.data.artifactRetention,
        resolvedRetention["retention.artifactSeconds"],
    );
    const rollbackRetentionSeconds = parseGcDurationSeconds(
        parsed.data.rollbackRetention,
        resolvedRetention["retention.rollbackSeconds"],
    );

    const { queued } = await enqueueExpiredDeployments(db, {
        dataDir: deps.dataDir,
        rollbackRetentionSeconds,
    });

    const collected: string[] = [];
    for (let i = 0; i < COLLECT_BATCH; i++) {
        const id = await withModelMutation(db, deps.dataDir, async (trx) => {
            const candidate = await eligible(
                trx.selectFrom("artifact as a").select(["a.id", "a.organization_id"]),
                artifactRetentionSeconds,
            )
                .orderBy("a.created_at")
                .limit(1)
                .executeTakeFirst();
            if (!candidate) return null;
            await trx
                .updateTable("artifact")
                .set({ collected_at: sql<Date>`now()` })
                .where("id", "=", candidate.id)
                .execute();
            await trx
                .insertInto("audit_event")
                .values({
                    actor: "system",
                    action: "artifact.collected",
                    target_type: "artifact",
                    target_id: candidate.id,
                    organization_id: candidate.organization_id,
                })
                .execute();
            return candidate.id;
        });
        if (!id) break;
        collected.push(id);
    }

    const result: GcResult = {
        expiredDeploymentsQueued: queued.length,
        artifactsCollected: collected.length,
        orphanFilesRemoved: 0,
        orphanFilesRestored: 0,
    };

    await recordAudit(db, {
        actor: principal,
        action: "gc.triggered",
        targetType: "instance",
        targetId: "gc",
        detail: JSON.stringify({
            ...result,
            artifactRetentionSeconds,
            rollbackRetentionSeconds,
        }),
    });

    return result;
}
