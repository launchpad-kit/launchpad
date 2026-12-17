import type { Database } from "@launchpad-kit/database";
import { lockDeploymentRecovery } from "@launchpad-kit/database/deployment-lock";
import type { Kysely } from "kysely";

export const MODEL_TABLES = [
    "app",
    "deployment",
    "app_deployment_event",
    "app_alias",
    "promotion_operation",
    "deployment_deletion_operation",
    "hostname_reservation",
    "app_name_reservation",
] as const;

type Db = Kysely<Database>;

export class DeploymentRecoveryError extends Error {
    override name = "DeploymentRecoveryError";
}

export async function assertModelMutationsReady(db: Db, _dataDir: string) {
    const gate = await db
        .selectFrom("instance_state")
        .select("value")
        .where("key", "=", "deployment_recovery")
        .executeTakeFirst();
    if (gate?.value !== "ready") {
        throw new DeploymentRecoveryError(
            "The deployment database recovery gate is blocked or missing.",
        );
    }
}

export async function withModelMutation<T>(db: Db, dataDir: string, run: (trx: Db) => Promise<T>) {
    return db.transaction().execute(async (trx) => {
        await lockDeploymentRecovery(trx, false);
        await assertModelMutationsReady(trx, dataDir);
        return run(trx);
    });
}
