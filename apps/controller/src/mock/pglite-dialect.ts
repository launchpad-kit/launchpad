import type { PGlite } from "@electric-sql/pglite";
import {
    CompiledQuery,
    PostgresAdapter,
    PostgresIntrospector,
    PostgresQueryCompiler,
    type DatabaseConnection,
    type Dialect,
    type DialectAdapter,
    type Driver,
    type Kysely,
    type QueryCompiler,
    type QueryResult,
    type TransactionSettings,
} from "kysely";

class PGliteConnection implements DatabaseConnection {
    constructor(private readonly client: PGlite) {}

    async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
        if (compiledQuery.parameters.length === 0) {
            const results = await this.client.exec(compiledQuery.sql);
            const last = results[results.length - 1];
            return {
                rows: (last?.rows ?? []) as R[],
                numAffectedRows:
                    last?.affectedRows !== undefined ? BigInt(last.affectedRows) : undefined,
            };
        }
        const result = await this.client.query<R>(
            compiledQuery.sql,
            compiledQuery.parameters as unknown[],
        );
        return {
            rows: result.rows,
            numAffectedRows:
                result.affectedRows !== undefined ? BigInt(result.affectedRows) : undefined,
        };
    }

    async *streamQuery<R>(compiledQuery: CompiledQuery): AsyncIterableIterator<QueryResult<R>> {
        const result = await this.executeQuery<R>(compiledQuery);
        yield result;
    }
}

class PGliteDriver implements Driver {
    private readonly connection: PGliteConnection;
    private lock: Promise<void> = Promise.resolve();
    private releaseCurrent: (() => void) | null = null;

    constructor(private readonly client: PGlite) {
        this.connection = new PGliteConnection(client);
    }

    async init(): Promise<void> {
        await this.client.waitReady;
    }

    async acquireConnection(): Promise<DatabaseConnection> {
        let release!: () => void;
        const next = new Promise<void>((resolve) => {
            release = resolve;
        });
        const previous = this.lock;
        this.lock = previous.then(() => next);
        await previous;
        this.releaseCurrent = release;
        return this.connection;
    }

    async beginTransaction(
        connection: DatabaseConnection,
        settings: TransactionSettings,
    ): Promise<void> {
        const sql = settings.isolationLevel
            ? `begin transaction isolation level ${settings.isolationLevel}`
            : "begin";
        await connection.executeQuery(CompiledQuery.raw(sql));
    }

    async commitTransaction(_connection: DatabaseConnection): Promise<void> {
        const results = await this.client.exec("commit");
        const command = results.at(-1)?.command;
        if (command === "ROLLBACK") {
            throw new Error(
                "Transaction was aborted before commit and was rolled back by PostgreSQL.",
            );
        }
    }

    async rollbackTransaction(connection: DatabaseConnection): Promise<void> {
        await connection.executeQuery(CompiledQuery.raw("rollback"));
    }

    async releaseConnection(): Promise<void> {
        const release = this.releaseCurrent;
        this.releaseCurrent = null;
        release?.();
    }

    async destroy(): Promise<void> {
        await this.client.close();
    }
}

export class PGliteDialect implements Dialect {
    constructor(private readonly client: PGlite) {}

    createAdapter(): DialectAdapter {
        return new PostgresAdapter();
    }

    createDriver(): Driver {
        return new PGliteDriver(this.client);
    }

    createIntrospector(db: Kysely<any>): PostgresIntrospector {
        return new PostgresIntrospector(db);
    }

    createQueryCompiler(): QueryCompiler {
        return new PostgresQueryCompiler();
    }
}
