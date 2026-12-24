import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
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
import { resolveArtifactPath } from "./artifacts";
import type { Principal } from "./authorization";
import { assertModelMutationsReady, withModelMutation } from "./deployment-recovery";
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

// The eligibility rule, applied to a query over `artifact as a`. It is used twice per
// collection: to pick a candidate, and again after the row is locked, because a deployment
// can commit in between and the first answer is then out of date.
function eligible<O>(
    query: SelectQueryBuilder<Database & { a: ArtifactTable }, "a", O>,
    retentionSeconds: number,
): SelectQueryBuilder<Database & { a: ArtifactTable }, "a", O> {
    const q = query;
    return q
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

export interface CollectOptions {
    dataDir: string;
    retentionSeconds: number;
    limit?: number;
    // Test seams: run between choosing a candidate and locking it, and between the commit
    // and the removal of the old file. They exist so the races they stand for can be
    // reproduced deterministically; nothing in production sets them.
    afterCandidate?: (artifactId: string) => Promise<void>;
    afterCommit?: (artifactId: string) => Promise<void>;
}

// Collects stored archives nothing can need any more, one artifact per transaction. An
// artifact is eligible only when ALL of these hold:
//   - it is older than the retention period;
//   - no non-deleted deployment or unfinished/held deployment points at it;
//   - no deployment that used it was deleted within the retention period (so what was just
//     deleted can still be recovered by hand during that time).
// An upload nobody deployed is simply old enough. The row stays (marked collected) because
// deployments and audit records still point at it.
//
// Concurrency: a candidate is chosen, then locked, then judged AGAIN in a new statement (a
// deployment may have committed in between; once the row is locked none can). The archive is
// moved aside to a name only this collection knows, inside the transaction, and removed after
// the commit: a re-upload that restores the archive in the meantime writes the real name and
// is never touched, and a failed commit puts the file back.
// A collection runs under the model-mutation gate and records model-writer-seen even when it
// removes nothing. The record is history for operators; it does not decide recovery-clear.
export async function collectArtifacts(
    db: Db,
    options: CollectOptions,
): Promise<{ collected: string[] }> {
    const limit = options.limit ?? COLLECT_BATCH;
    if (!Number.isSafeInteger(limit) || limit < 1) {
        throw new Error("limit must be a positive integer.");
    }
    if (!Number.isFinite(options.retentionSeconds) || options.retentionSeconds < 0) {
        throw new Error("retentionSeconds must not be negative.");
    }
    const collected: string[] = [];
    const skipped: string[] = [];
    for (let round = 0; round < limit * 4 && collected.length < limit; round++) {
        let moved: { from: string; to: string } | null = null;
        let outcome:
            | { kind: "none" }
            | { kind: "skip"; id: string }
            | { kind: "collected"; id: string; to: string | null };
        try {
            outcome = await withModelMutation(db, options.dataDir, async (trx) => {
                const candidate = await (() => {
                    const q = eligible(
                        trx
                            .selectFrom("artifact as a")
                            .select(["a.id", "a.organization_id", "a.storage_key"]),
                        options.retentionSeconds,
                    );
                    return (skipped.length > 0 ? q.where("a.id", "not in", skipped) : q)
                        .orderBy("a.created_at")
                        .limit(1)
                        .executeTakeFirst();
                })();
                if (!candidate) return { kind: "none" } as const;
                // A key that is not one this module wrote cannot be moved or removed: leave the
                // row alone, and do not let it be the oldest candidate every round.
                let final: string;
                try {
                    final = resolveArtifactPath(options.dataDir, candidate.storage_key);
                } catch {
                    return { kind: "skip", id: candidate.id } as const;
                }
                await options.afterCandidate?.(candidate.id);
                // The owner's upload lock first, then the row, in the order finalizing an upload
                // takes them, so the two cannot wait on each other; and so a sweep or a
                // recovery (which take it per file) never sees an archive half moved.
                await sql`select pg_advisory_xact_lock(hashtextextended(${`artifacts:${candidate.storage_key.split("/")[1]}`}, 0))`.execute(
                    trx,
                );
                const locked = await trx
                    .selectFrom("artifact")
                    .select("id")
                    .where("id", "=", candidate.id)
                    .where("collected_at", "is", null)
                    .forUpdate()
                    .skipLocked()
                    .executeTakeFirst();
                if (!locked) return { kind: "skip", id: candidate.id } as const;
                // A new statement, so it sees what committed while this one waited.
                const still = await eligible(
                    trx.selectFrom("artifact as a").select("a.id"),
                    options.retentionSeconds,
                )
                    .where("a.id", "=", candidate.id)
                    .executeTakeFirst();
                if (!still) return { kind: "skip", id: candidate.id } as const;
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
                const aside = `${final}.${randomBytes(8).toString("hex")}.gone`;
                const renamed = await fs.rename(final, aside).then(
                    () => true,
                    (error: NodeJS.ErrnoException) => {
                        if (error.code === "ENOENT") return false;
                        throw error;
                    },
                );
                if (renamed) moved = { from: final, to: aside };
                return { kind: "collected", id: candidate.id, to: renamed ? aside : null } as const;
            });
        } catch (error) {
            // The commit did not happen: the row still claims an archive, so it goes back.
            const undo = moved as { from: string; to: string } | null;
            if (undo) await fs.rename(undo.to, undo.from).catch(() => undefined);
            throw error;
        }
        if (outcome.kind === "none") break;
        if (outcome.kind === "skip") {
            skipped.push(outcome.id);
            continue;
        }
        await options.afterCommit?.(outcome.id);
        if (outcome.to) await fs.rm(outcome.to, { force: true });
        collected.push(outcome.id);
    }
    return { collected };
}

const KEY_DIR = /^[0-9a-f]{32}$/;
const KEY_FILE = /^[0-9a-f]{64}\.tar\.gz$/;
// What a collection moves an archive to before removing it for good.
const ASIDE_FILE = /^[0-9a-f]{64}\.tar\.gz\.[0-9a-f]{16}\.gone$/;
export const MAX_SWEPT_FILES = 10_000;

// Removes archive files nothing refers to: no live artifact row names them (none, or one
// marked collected), and the file is older than the retention period (a younger one may be an
// upload whose row is not committed yet). Only files named the way this module stores them,
// two levels below `artifacts/`, are looked at. The walk is bounded.
//
// A moved-aside file belongs to a collection. If its artifact is collected (or unknown) it is
// removed once it has been aside for the retention. If the artifact is still live, the
// collection never committed (its process died between the move and the commit): the
// archive is the only copy, so it is put back, never removed.
//
// Each change is made under the owner's upload lock, the one finalizing an upload holds
// while it stores the archive and makes its row live: the file and the row are looked at
// again under it, so an upload that lands after the first look is never deleted.
export async function sweepOrphanArtifactFiles(
    db: Db,
    options: {
        dataDir: string;
        retentionSeconds: number;
        // How long a moved-aside file of a live artifact is left alone before it is put back:
        // a collection in progress holds it aside for a moment. Defaults to a minute.
        graceMs?: number;
        // Upper bound on recognized files visited in one call; defaults to MAX_SWEPT_FILES.
        maxFiles?: number;
        // Resume after the last `${owner}/${name}` key visited by a previous bounded call so
        // unchanged prefixes of live files do not starve later orphans across runs.
        cursor?: string | null;
        // Look only at moved-aside files (what recovery needs), not counting the rest.
        asideOnly?: boolean;
        // Stop scanning between entries when aborted (e.g. shutdown or startup deadline).
        signal?: AbortSignal;
        // Test seam: runs after a file was judged removable and before it is removed, so the
        // race it stands for (an upload landing in that gap) can be reproduced.
        beforeRemove?: (file: string) => Promise<void>;
    },
): Promise<{ removed: number; restored: number; nextCursor: string | null }> {
    options.signal?.throwIfAborted();
    await assertModelMutationsReady(db, options.dataDir);
    const root = path.join(options.dataDir, "artifacts");
    const graceMs = options.graceMs ?? 60_000;
    const maxFiles = options.maxFiles ?? MAX_SWEPT_FILES;
    const cursor = options.cursor ?? null;
    const cursorOwner = cursor ? cursor.slice(0, cursor.indexOf("/")) : null;
    let removed = 0;
    let restored = 0;
    let seen = 0;
    let lastKey: string | null = cursor;
    const owners = (await fs.readdir(root).catch(() => [] as string[])).sort();
    for (const owner of owners) {
        options.signal?.throwIfAborted();
        if (!KEY_DIR.test(owner)) continue;
        if (cursorOwner && owner < cursorOwner) continue;
        // A plain directory only: a link here could point the sweep outside the data directory.
        const entry = await fs.lstat(path.join(root, owner)).catch(() => null);
        if (!entry?.isDirectory()) continue;
        const names = (await fs.readdir(path.join(root, owner)).catch(() => [] as string[])).sort();
        for (const name of names) {
            options.signal?.throwIfAborted();
            const aside = ASIDE_FILE.test(name);
            if (!aside && (options.asideOnly || !KEY_FILE.test(name))) continue;
            const key = `${owner}/${name}`;
            if (cursor && key <= cursor) continue;
            if (++seen > maxFiles) return { removed, restored, nextCursor: lastKey };
            lastKey = key;
            const file = path.join(root, owner, name);
            const base = aside ? name.slice(0, name.indexOf(".tar.gz") + ".tar.gz".length) : name;
            const baseKey = `artifacts/${owner}/${base}`;
            const outcome = await withModelMutation(db, options.dataDir, async (trx) => {
                await sql`select pg_advisory_xact_lock(hashtextextended(${`artifacts:${owner}`}, 0))`.execute(
                    trx,
                );
                const stat = await fs.lstat(file).catch(() => null);
                if (!stat?.isFile()) return "kept" as const;
                const live = await trx
                    .selectFrom("artifact")
                    .select("id")
                    .where("storage_key", "=", baseKey)
                    .where("collected_at", "is", null)
                    .executeTakeFirst();
                // A moved-aside file keeps its archive's modification time; the move itself
                // is what ctime records.
                const since = aside ? stat.ctimeMs : stat.mtimeMs;
                const age = Date.now() - since;
                if (aside && live) {
                    if (age <= graceMs) return "kept" as const;
                    const target = path.join(root, owner, base);
                    const present = await fs.lstat(target).then(
                        () => true,
                        () => false,
                    );
                    if (present) {
                        // The archive is back (a re-upload repaired it): this copy is spare.
                        await fs.rm(file, { force: true });
                        return "removed" as const;
                    }
                    await fs.rename(file, target);
                    return "restored" as const;
                }
                if (age <= options.retentionSeconds * 1000) return "kept" as const;
                if (!aside && live) return "kept" as const;
                await options.beforeRemove?.(file);
                await fs.rm(file, { force: true });
                return "removed" as const;
            });
            if (outcome === "removed") removed++;
            if (outcome === "restored") restored++;
        }
    }
    return { removed, restored, nextCursor: null };
}

// For a worker's start, before it claims anything: puts back every archive a collection that
// died before its commit left aside, so a live artifact never points at a missing file. No
// grace period is needed: a collection in progress (this worker's or another's) holds the
// owner's upload lock, which every file here is judged under, so it is seen either before it
// moved the archive or after it committed.
export async function recoverInterruptedCollections(
    db: Db,
    options: { dataDir: string; signal?: AbortSignal },
): Promise<{ restored: number }> {
    const { restored } = await sweepOrphanArtifactFiles(db, {
        dataDir: options.dataDir,
        // Nothing ordinary is removed: only what belongs to a live artifact is touched.
        retentionSeconds: Number.POSITIVE_INFINITY,
        graceMs: 0,
        // Every moved-aside file is looked at once, however many ordinary archives there are:
        // a bound that stopped early could leave a live artifact without its file.
        asideOnly: true,
        maxFiles: Number.POSITIVE_INFINITY,
        signal: options.signal,
    });
    return { restored };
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

// On-demand collection of the archive(s) attached to a deleted deployment, bypassing the
// artifact retention window. Shared artifacts that are still referenced by any non-deleted
// or unfinished deployment in the organization are left intact and reported in `skipped`.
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
        let moved: { from: string; to: string } | null = null;
        let outcome:
            | { kind: "already-gone" }
            | { kind: "skipped" }
            | { kind: "collected"; to: string | null };
        try {
            outcome = await withModelMutation(db, deps.dataDir, async (trx) => {
                await requireMembership(trx, principal, organizationId, "app:delete");
                const artifact = await trx
                    .selectFrom("artifact")
                    .select(["id", "storage_key", "collected_at"])
                    .where("id", "=", artifactId)
                    .where("organization_id", "=", organizationId)
                    .executeTakeFirst();
                if (!artifact || artifact.collected_at !== null) {
                    return { kind: "already-gone" } as const;
                }
                let final: string;
                try {
                    final = resolveArtifactPath(deps.dataDir, artifact.storage_key);
                } catch {
                    return { kind: "skipped" } as const;
                }
                const owner = artifact.storage_key.split("/")[1]!;
                await sql`select pg_advisory_xact_lock(hashtextextended(${`artifacts:${owner}`}, 0))`.execute(
                    trx,
                );
                const locked = await trx
                    .selectFrom("artifact")
                    .select("id")
                    .where("id", "=", artifactId)
                    .where("organization_id", "=", organizationId)
                    .where("collected_at", "is", null)
                    .forUpdate()
                    .executeTakeFirst();
                if (!locked) return { kind: "already-gone" } as const;

                const canCollect = await unreferencedByLiveDeployment(
                    trx.selectFrom("artifact as a").select("a.id"),
                )
                    .where("a.id", "=", artifactId)
                    .executeTakeFirst();
                if (!canCollect) return { kind: "skipped" } as const;

                const sharedWithOtherProject = await trx
                    .selectFrom("artifact_project")
                    .select("project_id")
                    .where("artifact_id", "=", artifactId)
                    .where("organization_id", "=", organizationId)
                    .where("project_id", "<>", deployment.project_id)
                    .executeTakeFirst();
                if (sharedWithOtherProject) return { kind: "skipped" } as const;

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

                const aside = `${final}.${randomBytes(8).toString("hex")}.gone`;
                const renamed = await fs.rename(final, aside).then(
                    () => true,
                    (error: NodeJS.ErrnoException) => {
                        if (error.code === "ENOENT") return false;
                        throw error;
                    },
                );
                if (renamed) moved = { from: final, to: aside };
                return { kind: "collected", to: renamed ? aside : null } as const;
            });
        } catch (error) {
            const undo = moved as { from: string; to: string } | null;
            if (undo) await fs.rename(undo.to, undo.from).catch(() => undefined);
            throw error;
        }
        if (outcome.kind === "collected") {
            if (outcome.to) await fs.rm(outcome.to, { force: true });
            collected.push(artifactId);
        } else if (outcome.kind === "skipped") {
            skipped.push(artifactId);
        }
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

// On-demand instance-wide garbage collection for the instance operator: queues expired
// unaliased deployments, collects eligible artifacts, and sweeps orphan archive files.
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
    const { collected } = await collectArtifacts(db, {
        dataDir: deps.dataDir,
        retentionSeconds: artifactRetentionSeconds,
    });
    let removed = 0;
    let restored = 0;
    let cursor: string | null = null;
    do {
        const page = await sweepOrphanArtifactFiles(db, {
            dataDir: deps.dataDir,
            retentionSeconds: artifactRetentionSeconds,
            cursor,
        });
        removed += page.removed;
        restored += page.restored;
        cursor = page.nextCursor;
    } while (cursor !== null);

    const result: GcResult = {
        expiredDeploymentsQueued: queued.length,
        artifactsCollected: collected.length,
        orphanFilesRemoved: removed,
        orphanFilesRestored: restored,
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
