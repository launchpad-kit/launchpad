import type { Kysely } from "kysely";
import { Migrator, type Migration } from "kysely/migration";

const migrationModules = import.meta.glob<Migration>(
    ["./migrations/*.ts", "!./migrations/*.d.ts"],
    {
        eager: true,
    },
);

// Statically discovered migrations for runtimes without filesystem access (such as browser PGlite).
// `static-migrations.spec.ts` verifies this registry stays in lockstep with `src/migrations/`.
export const STATIC_MIGRATIONS: Record<string, Migration> = Object.fromEntries(
    Object.entries(migrationModules)
        .map(([filePath, mod]) => [filePath.replace(/^\.\/migrations\/|\.ts$/g, ""), mod] as const)
        .sort(([a], [b]) => a.localeCompare(b)),
);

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
