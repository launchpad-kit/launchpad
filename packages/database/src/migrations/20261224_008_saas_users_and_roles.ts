import { type Kysely, sql } from "kysely";

// Move single-operator enforcement from the database index to the service layer,
// widen instance roles to include read-only `support`, and add `user.disabled_at`
// for account suspension.
export async function up(db: Kysely<unknown>): Promise<void> {
    await sql`
        DROP INDEX IF EXISTS user_single_operator_idx;
        ALTER TABLE "user" DROP CONSTRAINT IF EXISTS user_role_check;
        ALTER TABLE "user" ADD CONSTRAINT user_role_check CHECK ("role" IN ('user', 'support', 'operator'));
        ALTER TABLE "user" ADD COLUMN IF NOT EXISTS disabled_at timestamptz;
    `.execute(db);
}
