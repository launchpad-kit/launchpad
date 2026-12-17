import { Kysely } from "kysely";
import { BunSqlDialect, type BunSqlOptions } from "./bun-sql-dialect";
import type { Database } from "./schema";

export * from "./schema";
export {
    assertSchemaCurrent,
    migrateToLatest,
    migrationStatus,
    type MigrationStatus,
} from "./migrate";
export { migrateWithStaticMigrations, STATIC_MIGRATIONS } from "./static-migrations";
export { classifyDatabaseError, SchemaMismatchError, type DatabaseErrorKind } from "./errors";

// Explicit construction only; importing this package never opens a connection.
// One instance serves both Launchpad queries and Better Auth; the composition
// root closes it once with `destroy()`.
export function createDatabase(
    connectionString: string,
    options: BunSqlOptions = {},
): Kysely<Database> {
    return new Kysely<Database>({ dialect: new BunSqlDialect(connectionString, options) });
}
