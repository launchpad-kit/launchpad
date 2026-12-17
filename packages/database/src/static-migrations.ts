import type { Kysely } from "kysely";
import { Migrator, type Migration } from "kysely/migration";
import * as m20261124_001_initial_schema from "./migrations/20261124_001_initial_schema";
import * as m20261126_002_worker_heartbeat from "./migrations/20261126_002_worker_heartbeat";
import * as m20261128_003_app_settings from "./migrations/20261128_003_app_settings";
import * as m20261215_004_multi_runtime_deployments from "./migrations/20261215_004_multi_runtime_deployments";
import * as m20261215_005_env_vars_and_secrets from "./migrations/20261215_005_env_vars_and_secrets";

// Statically registered migrations for runtimes without filesystem access (such as browser PGlite).
// `static-migrations.spec.ts` verifies this registry stays in lockstep with `src/migrations/`.
export const STATIC_MIGRATIONS: Record<string, Migration> = {
    "20261124_001_initial_schema": m20261124_001_initial_schema,
    "20261126_002_worker_heartbeat": m20261126_002_worker_heartbeat,
    "20261128_003_app_settings": m20261128_003_app_settings,
    "20261215_004_multi_runtime_deployments": m20261215_004_multi_runtime_deployments,
    "20261215_005_env_vars_and_secrets": m20261215_005_env_vars_and_secrets,
};

export async function migrateWithStaticMigrations(db: Kysely<any>) {
    const migrator = new Migrator({
        db,
        provider: {
            getMigrations: async () => STATIC_MIGRATIONS,
        },
        migrationTableName: "launchpad_migration",
        migrationLockTableName: "launchpad_migration_lock",
    });
    const { error, results } = await migrator.migrateToLatest();
    if (error) {
        throw error instanceof Error ? error : new Error(String(error));
    }
    return (results ?? []).map((r) => ({ name: r.migrationName, status: r.status }));
}
