import { type Kysely, sql } from "kysely";

// Add hierarchical runtime settings (`runtime_setting_meta` + `runtime_setting`) with
// DB-backed JSON Schema metadata, monotonic child policies (`hidden` | `locked` | `editable`),
// composite tenant FKs, and support for `'evicted'` deployment deletions.
export async function up(db: Kysely<unknown>): Promise<void> {
    await sql`
        CREATE TABLE public.runtime_setting_meta (
            key text PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 128),
            label text NOT NULL CHECK (length(label) BETWEEN 1 AND 120),
            description text NOT NULL CHECK (length(description) <= 1000),
            category text NOT NULL CHECK (length(category) BETWEEN 1 AND 64),
            value_schema jsonb NOT NULL,
            allowed_scopes text[] NOT NULL
                CHECK (
                    cardinality(allowed_scopes) > 0
                    AND allowed_scopes <@ ARRAY['global', 'organization', 'project', 'app']::text[]
                ),
            constraint_kind text NOT NULL DEFAULT 'none'
                CHECK (constraint_kind IN ('max', 'min', 'boolean-disable-only', 'none')),
            default_value jsonb NOT NULL,
            default_child_policy text NOT NULL DEFAULT 'locked'
                CHECK (default_child_policy IN ('hidden', 'locked', 'editable')),
            env_var text CHECK (env_var IS NULL OR length(env_var) BETWEEN 1 AND 128),
            ui_hints jsonb NOT NULL DEFAULT '{}'::jsonb,
            updated_at timestamptz NOT NULL DEFAULT now()
        );

        CREATE TABLE public.runtime_setting (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            scope_level text NOT NULL
                CHECK (scope_level IN ('global', 'organization', 'project', 'app')),
            organization_id text REFERENCES public."organization"(id) ON DELETE CASCADE,
            project_id uuid,
            app_id uuid,
            key text NOT NULL REFERENCES public.runtime_setting_meta(key) ON DELETE RESTRICT,
            value jsonb,
            child_policy text CHECK (child_policy IN ('hidden', 'locked', 'editable')),
            updated_by text REFERENCES public."user"(id) ON DELETE RESTRICT,
            updated_at timestamptz NOT NULL DEFAULT now(),
            CHECK (value IS NOT NULL OR child_policy IS NOT NULL),
            FOREIGN KEY (organization_id, project_id)
                REFERENCES public.project(organization_id, id) ON DELETE CASCADE,
            FOREIGN KEY (organization_id, project_id, app_id)
                REFERENCES public.app(organization_id, project_id, id) ON DELETE CASCADE,
            CHECK (
                (scope_level = 'global'       AND organization_id IS NULL     AND project_id IS NULL     AND app_id IS NULL) OR
                (scope_level = 'organization' AND organization_id IS NOT NULL AND project_id IS NULL     AND app_id IS NULL) OR
                (scope_level = 'project'      AND organization_id IS NOT NULL AND project_id IS NOT NULL AND app_id IS NULL) OR
                (scope_level = 'app'          AND organization_id IS NOT NULL AND project_id IS NOT NULL AND app_id IS NOT NULL)
            )
        );

        CREATE UNIQUE INDEX runtime_setting_global_key_idx
            ON public.runtime_setting (key)
            WHERE scope_level = 'global';

        CREATE UNIQUE INDEX runtime_setting_org_key_idx
            ON public.runtime_setting (organization_id, key)
            WHERE scope_level = 'organization';

        CREATE UNIQUE INDEX runtime_setting_project_key_idx
            ON public.runtime_setting (project_id, key)
            WHERE scope_level = 'project';

        CREATE UNIQUE INDEX runtime_setting_app_key_idx
            ON public.runtime_setting (app_id, key)
            WHERE scope_level = 'app';

        CREATE INDEX runtime_setting_org_lookup_idx
            ON public.runtime_setting (organization_id, scope_level)
            WHERE organization_id IS NOT NULL;

        -- Seed the initial 12 built-in runtime settings.
        INSERT INTO public.runtime_setting_meta (
            key, label, description, category, value_schema, allowed_scopes,
            constraint_kind, default_value, default_child_policy, env_var, ui_hints
        ) VALUES
            (
                'deployments.maxPerApp',
                'Max deployments per app',
                'Maximum number of active deployments allowed for a single app at the same time.',
                'Deployments',
                '{"type":"integer","minimum":1,"maximum":1000}'::jsonb,
                ARRAY['global','organization','project','app']::text[],
                'max',
                '20'::jsonb,
                'locked',
                'LAUNCHPAD_MAX_DEPLOYMENTS_PER_APP',
                '{"unit":"deployments","order":10}'::jsonb
            ),
            (
                'deployments.autoEvictOnMax',
                'Auto-evict oldest deployments at limit',
                'When an app reaches its maximum deployment limit, automatically queue the oldest unpinned finished deployments for deletion so the new deployment can proceed.',
                'Deployments',
                '{"type":"boolean"}'::jsonb,
                ARRAY['global','organization','project','app']::text[],
                'none',
                'false'::jsonb,
                'locked',
                'LAUNCHPAD_AUTO_EVICT_ON_MAX_DEPLOYMENTS',
                '{"order":20}'::jsonb
            ),
            (
                'deployments.maxPerOrg',
                'Max deployments per organization',
                'Maximum number of deployments allowed across all apps in an organization.',
                'Deployments',
                '{"type":"integer","minimum":1,"maximum":100000}'::jsonb,
                ARRAY['global','organization']::text[],
                'max',
                '100'::jsonb,
                'locked',
                'LAUNCHPAD_MAX_DEPLOYMENTS',
                '{"unit":"deployments","order":30}'::jsonb
            ),
            (
                'deployments.defaultTtlSeconds',
                'Default deployment TTL',
                'Default lifetime in seconds for new deployments when no explicit TTL is requested.',
                'Deployments',
                '{"type":"integer","minimum":1,"maximum":31536000}'::jsonb,
                ARRAY['global','organization','project','app']::text[],
                'max',
                '604800'::jsonb,
                'locked',
                'LAUNCHPAD_DEFAULT_TTL',
                '{"unit":"seconds","widget":"duration","order":40}'::jsonb
            ),
            (
                'deployments.maxTtlSeconds',
                'Maximum deployment TTL',
                'Upper bound in seconds on the TTL that may be requested for a deployment.',
                'Deployments',
                '{"type":"integer","minimum":1,"maximum":31536000}'::jsonb,
                ARRAY['global','organization','project','app']::text[],
                'max',
                '2592000'::jsonb,
                'locked',
                'LAUNCHPAD_MAX_TTL',
                '{"unit":"seconds","widget":"duration","order":50}'::jsonb
            ),
            (
                'apps.maxPerOrg',
                'Max apps per organization',
                'Maximum number of active apps allowed inside a single organization.',
                'Apps',
                '{"type":"integer","minimum":1,"maximum":100000}'::jsonb,
                ARRAY['global','organization']::text[],
                'max',
                '10'::jsonb,
                'locked',
                'LAUNCHPAD_MAX_APPS',
                '{"unit":"apps","order":60}'::jsonb
            ),
            (
                'aliases.maxPerApp',
                'Max aliases per app',
                'Maximum number of generated aliases allowed on a single app.',
                'Aliases',
                '{"type":"integer","minimum":1,"maximum":1000}'::jsonb,
                ARRAY['global','organization','project','app']::text[],
                'max',
                '5'::jsonb,
                'locked',
                'LAUNCHPAD_MAX_ALIASES_PER_APP',
                '{"unit":"aliases","order":70}'::jsonb
            ),
            (
                'aliases.maxPerOrg',
                'Max aliases per organization',
                'Maximum number of generated aliases allowed across an organization.',
                'Aliases',
                '{"type":"integer","minimum":1,"maximum":100000}'::jsonb,
                ARRAY['global','organization']::text[],
                'max',
                '50'::jsonb,
                'locked',
                'LAUNCHPAD_MAX_ALIASES',
                '{"unit":"aliases","order":80}'::jsonb
            ),
            (
                'customDomains.maxPerApp',
                'Max custom domains per app',
                'Maximum number of active custom domains allowed on a single app.',
                'Custom domains',
                '{"type":"integer","minimum":1,"maximum":1000}'::jsonb,
                ARRAY['global','organization','project','app']::text[],
                'max',
                '5'::jsonb,
                'locked',
                'LAUNCHPAD_MAX_CUSTOM_DOMAINS_PER_APP',
                '{"unit":"domains","order":90}'::jsonb
            ),
            (
                'customDomains.maxPerOrg',
                'Max custom domains per organization',
                'Maximum number of active custom domains allowed across an organization.',
                'Custom domains',
                '{"type":"integer","minimum":1,"maximum":100000}'::jsonb,
                ARRAY['global','organization']::text[],
                'max',
                '50'::jsonb,
                'locked',
                'LAUNCHPAD_MAX_CUSTOM_DOMAINS',
                '{"unit":"domains","order":100}'::jsonb
            ),
            (
                'retention.rollbackSeconds',
                'Rollback retention window',
                'Seconds to retain an unpinned deployment for rollback before automatic expiry.',
                'Retention',
                '{"type":"integer","minimum":1,"maximum":2592000}'::jsonb,
                ARRAY['global']::text[],
                'none',
                '604800'::jsonb,
                'hidden',
                'LAUNCHPAD_ROLLBACK_RETENTION',
                '{"unit":"seconds","widget":"duration","order":110}'::jsonb
            ),
            (
                'retention.artifactSeconds',
                'Artifact retention window',
                'Seconds to retain unreferenced uploaded artifacts before garbage collection.',
                'Retention',
                '{"type":"integer","minimum":3600,"maximum":7776000}'::jsonb,
                ARRAY['global']::text[],
                'none',
                '604800'::jsonb,
                'hidden',
                'LAUNCHPAD_ARTIFACT_RETENTION',
                '{"unit":"seconds","widget":"duration","order":120}'::jsonb
            );

        -- Extend deployment_deletion_operation.reason CHECK constraint to allow 'evicted'.
        DO $$
        DECLARE
            constraint_name text;
        BEGIN
            SELECT conname INTO constraint_name
            FROM pg_constraint
            WHERE conrelid = 'public.deployment_deletion_operation'::regclass
              AND contype = 'c'
              AND pg_get_constraintdef(oid) LIKE '%manual%'
              AND pg_get_constraintdef(oid) LIKE '%expired%'
              AND pg_get_constraintdef(oid) LIKE '%shutdown%';
            IF constraint_name IS NOT NULL THEN
                EXECUTE format(
                    'ALTER TABLE public.deployment_deletion_operation DROP CONSTRAINT %I',
                    constraint_name
                );
            END IF;
        END
        $$;

        ALTER TABLE public.deployment_deletion_operation
            ADD CONSTRAINT deployment_deletion_operation_reason_check
            CHECK (reason IN ('manual', 'expired', 'shutdown', 'evicted'));
    `.execute(db);
}
