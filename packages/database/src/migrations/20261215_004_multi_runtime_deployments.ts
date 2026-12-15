import { type Kysely, sql } from "kysely";

// Composable multi-runtime deployments: adds `deployment_unit` and `deployment.manifest`,
// and extends deployment/deletion step constraints for runtime-agnostic execution
// (`prepare`, `publish`, `verify` and `unpublish`, `remove-units`) while preserving legacy
// values so existing rows remain valid after upgrade.
export async function up(db: Kysely<unknown>): Promise<void> {
    await sql`
        ALTER TABLE public.deployment
            ADD COLUMN manifest jsonb
    `.execute(db);

    // Replace inline CHECK constraints on deployment (step_done, step_pending, succeeded guard)
    // by looking up their names dynamically in pg_constraint so upgrades never depend on
    // PostgreSQL's auto-generated suffix numbering.
    await sql`
        DO $$
        DECLARE
            c record;
        BEGIN
            FOR c IN
                SELECT conname, pg_get_constraintdef(oid) AS def
                FROM pg_constraint
                WHERE conrelid = 'public.deployment'::regclass
                  AND contype = 'c'
            LOOP
                IF c.def LIKE '%step_done%'
                   OR c.def LIKE '%step_pending%'
                   OR c.def LIKE '%image_tag%'
                THEN
                    EXECUTE format('ALTER TABLE public.deployment DROP CONSTRAINT %I', c.conname);
                END IF;
            END LOOP;
        END
        $$;
    `.execute(db);

    await sql`
        ALTER TABLE public.deployment
            ADD CONSTRAINT deployment_step_done_check CHECK (
                step_done IN (
                    'app', 'build', 'configure', 'load', 'verify',
                    'prepare', 'publish'
                )
            ),
            ADD CONSTRAINT deployment_step_pending_check CHECK (
                step_pending IN (
                    'app', 'build', 'configure', 'load', 'verify',
                    'prepare', 'publish'
                )
            ),
            ADD CONSTRAINT deployment_succeeded_check CHECK (
                status <> 'succeeded' OR (
                    finished_at IS NOT NULL AND (
                        manifest IS NOT NULL OR (image_tag IS NOT NULL AND image_id IS NOT NULL)
                    )
                )
            )
    `.execute(db);

    await sql`
        DO $$
        DECLARE
            c record;
        BEGIN
            FOR c IN
                SELECT conname, pg_get_constraintdef(oid) AS def
                FROM pg_constraint
                WHERE conrelid = 'public.deployment_deletion_operation'::regclass
                  AND contype = 'c'
            LOOP
                IF c.def LIKE '%step_done%' OR c.def LIKE '%step_pending%' THEN
                    EXECUTE format(
                        'ALTER TABLE public.deployment_deletion_operation DROP CONSTRAINT %I',
                        c.conname
                    );
                END IF;
            END LOOP;
        END
        $$;
    `.execute(db);

    await sql`
        ALTER TABLE public.deployment_deletion_operation
            ADD CONSTRAINT deployment_deletion_step_done_check CHECK (
                step_done IN ('destroy', 'images', 'unpublish', 'remove-units')
            ),
            ADD CONSTRAINT deployment_deletion_step_pending_check CHECK (
                step_pending IN ('destroy', 'images', 'unpublish', 'remove-units')
            )
    `.execute(db);

    await sql`
        CREATE TABLE public.deployment_unit (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            organization_id text NOT NULL,
            deployment_id uuid NOT NULL,
            name text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
            runtime text NOT NULL CHECK (runtime IN ('static', 'workerd', 'container')),
            artifact_id uuid,
            spec jsonb NOT NULL DEFAULT '{}'::jsonb,
            target_ref jsonb,
            status text NOT NULL DEFAULT 'pending' CHECK (
                status IN ('pending', 'prepared', 'removed', 'failed')
            ),
            created_at timestamptz NOT NULL DEFAULT now(),
            updated_at timestamptz NOT NULL DEFAULT now(),
            UNIQUE (deployment_id, name),
            FOREIGN KEY (organization_id, deployment_id)
                REFERENCES public.deployment(organization_id, id) ON DELETE RESTRICT,
            FOREIGN KEY (organization_id, artifact_id)
                REFERENCES public.artifact(organization_id, id) ON DELETE RESTRICT
        );
        CREATE INDEX deployment_unit_deployment_idx
            ON public.deployment_unit(deployment_id);
    `.execute(db);
}
