import { type Kysely, sql } from "kysely";

// Encrypted per-project/per-unit environment variables and immutable per-deployment snapshots
// for dynamic runtimes (workerd, container). Plaintext values are never stored in PostgreSQL.
export async function up(db: Kysely<unknown>): Promise<void> {
    await sql`
        CREATE TABLE public.project_env_var (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            organization_id text NOT NULL,
            project_id uuid NOT NULL,
            unit_name text NOT NULL DEFAULT '' CHECK (
                unit_name = '' OR unit_name ~ '^[a-z0-9][a-z0-9-]{0,62}$'
            ),
            key text NOT NULL CHECK (key ~ '^[A-Z_][A-Z0-9_]{0,127}$'),
            secret boolean NOT NULL DEFAULT true,
            key_id text NOT NULL CHECK (length(key_id) BETWEEN 1 AND 64),
            ciphertext text NOT NULL CHECK (length(ciphertext) BETWEEN 1 AND 131072),
            created_by text NOT NULL REFERENCES public."user"(id) ON DELETE RESTRICT,
            created_at timestamptz NOT NULL DEFAULT now(),
            updated_at timestamptz NOT NULL DEFAULT now(),
            UNIQUE (project_id, unit_name, key),
            FOREIGN KEY (organization_id, project_id)
                REFERENCES public.project(organization_id, id) ON DELETE RESTRICT
        );
        CREATE INDEX project_env_var_project_idx
            ON public.project_env_var(organization_id, project_id);

        CREATE TABLE public.deployment_unit_env (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            organization_id text NOT NULL,
            deployment_id uuid NOT NULL,
            unit_name text NOT NULL CHECK (unit_name ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
            key text NOT NULL CHECK (key ~ '^[A-Z_][A-Z0-9_]{0,127}$'),
            secret boolean NOT NULL DEFAULT true,
            key_id text NOT NULL CHECK (length(key_id) BETWEEN 1 AND 64),
            ciphertext text NOT NULL CHECK (length(ciphertext) BETWEEN 1 AND 131072),
            created_at timestamptz NOT NULL DEFAULT now(),
            UNIQUE (deployment_id, unit_name, key),
            FOREIGN KEY (organization_id, deployment_id)
                REFERENCES public.deployment(organization_id, id) ON DELETE RESTRICT
        );
        CREATE INDEX deployment_unit_env_deployment_idx
            ON public.deployment_unit_env(deployment_id, unit_name);
    `.execute(db);
}
