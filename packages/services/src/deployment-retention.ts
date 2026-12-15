import type { Database } from "@launchpad-kit/database";
import { type Kysely, sql } from "kysely";
import { appendDeploymentEvent } from "./deployment-claims";
import { withModelMutation } from "./deployment-recovery";
import { isDeploymentPinned, OPEN_OPERATION_STATUSES } from "./pins";

type Db = Kysely<Database>;

const FINISHED = ["succeeded", "failed", "cancelled"] as const;
const databaseNow = sql<Date>`clock_timestamp()`;

export const EXPIRY_BATCH = 20;

export interface EnqueueExpiredOptions {
    dataDir: string;
    rollbackRetentionSeconds: number;
    limit?: number;
    // Test seam: runs after selecting an unlocked candidate and before taking the app and
    // deployment locks, so concurrent pin/deletion races can be reproduced deterministically.
    afterCandidate?: (deploymentId: string) => Promise<void>;
}

// Queues deletion operations (`reason = 'expired'`, `requested_by = null`) for finished active
// deployments whose retention deadline has passed and that hold no alias or open promotion pin.
//
// Eligibility follows docs/design/deployment-modes.md:
//   - `app.state = 'active'` (shutting-down apps handle their own teardown explicitly);
//   - `deployment.desired_state = 'active'` and `status IN ('succeeded', 'failed', 'cancelled')`;
//   - `clock_timestamp() >= max(preview_expires_at, last_unpinned_at + rollbackRetentionSeconds)`
//     (with the second term absent for a never-pinned deployment);
//   - no alias points at the deployment and no open promotion operation references it.
//
// Lock order (one candidate per transaction): recovery gate -> app row -> deployment row, matching
// promotion and manual deletion so a candidate cannot be pinned after eligibility is checked.
export async function enqueueExpiredDeployments(
    db: Db,
    options: EnqueueExpiredOptions,
): Promise<{ queued: string[] }> {
    const limit = options.limit ?? EXPIRY_BATCH;
    if (!Number.isSafeInteger(limit) || limit < 1) {
        throw new Error("limit must be a positive integer.");
    }
    if (
        !Number.isFinite(options.rollbackRetentionSeconds) ||
        options.rollbackRetentionSeconds < 0
    ) {
        throw new Error("rollbackRetentionSeconds must not be negative.");
    }

    const queued: string[] = [];
    const skipped: string[] = [];
    for (let round = 0; round < limit * 4 && queued.length < limit; round++) {
        const outcome = await withModelMutation(db, options.dataDir, async (trx) => {
            const candidate = await (() => {
                const base = trx
                    .selectFrom("deployment as d")
                    .innerJoin("app as a", "a.id", "d.app_id")
                    .select(["d.id", "d.app_id as appId"])
                    .where("a.state", "=", "active")
                    .where("d.desired_state", "=", "active")
                    .where("d.status", "in", [...FINISHED])
                    .where("d.preview_expires_at", "<=", databaseNow)
                    .where((eb) =>
                        eb.or([
                            eb("d.last_unpinned_at", "is", null),
                            eb(
                                sql<Date>`d.last_unpinned_at + (${options.rollbackRetentionSeconds} * interval '1 second')`,
                                "<=",
                                databaseNow,
                            ),
                        ]),
                    )
                    .where(({ not, exists, selectFrom }) =>
                        not(
                            exists(
                                selectFrom("app_alias as al")
                                    .select("al.id")
                                    .whereRef("al.target_deployment_id", "=", "d.id"),
                            ),
                        ),
                    )
                    .where(({ not, exists, selectFrom }) =>
                        not(
                            exists(
                                selectFrom("promotion_operation as po")
                                    .select("po.id")
                                    .where((eb) =>
                                        eb.or([
                                            eb(
                                                "po.previous_target_deployment_id",
                                                "=",
                                                eb.ref("d.id"),
                                            ),
                                            eb(
                                                "po.desired_target_deployment_id",
                                                "=",
                                                eb.ref("d.id"),
                                            ),
                                        ]),
                                    )
                                    .where("po.status", "in", [...OPEN_OPERATION_STATUSES]),
                            ),
                        ),
                    );
                return (skipped.length > 0 ? base.where("d.id", "not in", skipped) : base)
                    .orderBy("d.preview_expires_at")
                    .orderBy("d.id")
                    .limit(1)
                    .executeTakeFirst();
            })();
            if (!candidate) return { kind: "none" } as const;

            await options.afterCandidate?.(candidate.id);

            const appRow = await trx
                .selectFrom("app")
                .select("id")
                .where("id", "=", candidate.appId)
                .where("state", "=", "active")
                .forUpdate()
                .skipLocked()
                .executeTakeFirst();
            if (!appRow) return { kind: "skip", id: candidate.id } as const;

            const deployment = await trx
                .selectFrom("deployment")
                .select(["id", "organization_id", "app_id"])
                .where("id", "=", candidate.id)
                .where("desired_state", "=", "active")
                .where("status", "in", [...FINISHED])
                .where("preview_expires_at", "<=", databaseNow)
                .where((eb) =>
                    eb.or([
                        eb("last_unpinned_at", "is", null),
                        eb(
                            sql<Date>`last_unpinned_at + (${options.rollbackRetentionSeconds} * interval '1 second')`,
                            "<=",
                            databaseNow,
                        ),
                    ]),
                )
                .forUpdate()
                .skipLocked()
                .executeTakeFirst();
            if (!deployment) return { kind: "skip", id: candidate.id } as const;

            if (await isDeploymentPinned(trx, deployment.id)) {
                return { kind: "skip", id: candidate.id } as const;
            }

            await trx
                .insertInto("deployment_deletion_operation")
                .values({
                    organization_id: deployment.organization_id,
                    app_id: deployment.app_id,
                    deployment_id: deployment.id,
                    reason: "expired",
                    requested_by: null,
                })
                .execute();
            await trx
                .updateTable("deployment")
                .set({ desired_state: "deleting", updated_at: databaseNow })
                .where("id", "=", deployment.id)
                .executeTakeFirstOrThrow();
            await appendDeploymentEvent(
                trx,
                deployment,
                "deleting",
                "info",
                "Retention deadline passed; deletion queued.",
            );
            await trx
                .insertInto("audit_event")
                .values({
                    actor: "system",
                    action: "deployment.expiry-queued",
                    target_type: "deployment",
                    target_id: deployment.id,
                    organization_id: deployment.organization_id,
                })
                .execute();
            return { kind: "queued", id: deployment.id } as const;
        });

        if (outcome.kind === "none") break;
        if (outcome.kind === "skip") {
            skipped.push(outcome.id);
            continue;
        }
        queued.push(outcome.id);
    }

    return { queued };
}
