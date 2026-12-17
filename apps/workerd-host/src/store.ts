import { Database } from "bun:sqlite";

export interface WorkerRecord {
    workerId: string;
    bundleKey: string;
    compatibilityDate: string;
    entrypoint: string;
    env: Record<string, string>;
    updatedAt: string;
}

export class WorkerStore {
    private readonly db: Database;

    constructor(stateFile: string) {
        this.db = new Database(stateFile, { create: true, strict: true });
        this.db.run("PRAGMA journal_mode = WAL");
        this.db.run("PRAGMA synchronous = FULL");
        this.db.run(`
            CREATE TABLE IF NOT EXISTS worker_registration (
                worker_id TEXT PRIMARY KEY,
                bundle_key TEXT NOT NULL,
                compatibility_date TEXT NOT NULL,
                entrypoint TEXT NOT NULL,
                env_json TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )
        `);
    }

    put(record: Omit<WorkerRecord, "updatedAt">): WorkerRecord {
        const updatedAt = new Date().toISOString();
        this.db
            .query(
                `INSERT INTO worker_registration (worker_id, bundle_key, compatibility_date, entrypoint, env_json, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(worker_id) DO UPDATE SET
                   bundle_key = excluded.bundle_key,
                   compatibility_date = excluded.compatibility_date,
                   entrypoint = excluded.entrypoint,
                   env_json = excluded.env_json,
                   updated_at = excluded.updated_at`,
            )
            .run(
                record.workerId,
                record.bundleKey,
                record.compatibilityDate,
                record.entrypoint,
                JSON.stringify(record.env),
                updatedAt,
            );
        return { ...record, updatedAt };
    }

    get(workerId: string): WorkerRecord | null {
        const row = this.db
            .query(
                `SELECT worker_id, bundle_key, compatibility_date, entrypoint, env_json, updated_at
                 FROM worker_registration WHERE worker_id = ?1`,
            )
            .get(workerId) as {
            worker_id: string;
            bundle_key: string;
            compatibility_date: string;
            entrypoint: string;
            env_json: string;
            updated_at: string;
        } | null;
        if (!row) return null;
        return {
            workerId: row.worker_id,
            bundleKey: row.bundle_key,
            compatibilityDate: row.compatibility_date,
            entrypoint: row.entrypoint,
            env: JSON.parse(row.env_json) as Record<string, string>,
            updatedAt: row.updated_at,
        };
    }

    delete(workerId: string): boolean {
        const result = this.db
            .query("DELETE FROM worker_registration WHERE worker_id = ?1")
            .run(workerId);
        return result.changes > 0;
    }

    close(): void {
        this.db.close();
    }
}
