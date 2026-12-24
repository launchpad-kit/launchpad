import { type Kysely, sql } from "kysely";

// Evolve `app_alias` to support external custom domains (apex and subdomains) with DNS TXT
// verification, TLS status tracking, verified-active uniqueness, and safe reclamation after
// withdrawal, while preserving permanent tombstones for platform-generated aliases and deployments.
export async function up(db: Kysely<unknown>): Promise<void> {
    await sql`
        ALTER TABLE public.app_alias
            ADD COLUMN kind text NOT NULL DEFAULT 'generated'
                CHECK (kind IN ('generated', 'custom')),
            ADD COLUMN verification_state text NOT NULL DEFAULT 'verified'
                CHECK (verification_state IN ('pending', 'verified')),
            ADD COLUMN verification_token text
                CHECK (verification_token IS NULL OR length(verification_token) BETWEEN 16 AND 128),
            ADD COLUMN verified_at timestamptz,
            ADD COLUMN tls_status text NOT NULL DEFAULT 'none'
                CHECK (tls_status IN ('none', 'pending', 'active', 'error')),
            ADD COLUMN tls_error text
                CHECK (tls_error IS NULL OR length(tls_error) <= 500),
            ADD COLUMN tls_updated_at timestamptz;

        ALTER TABLE public.app_alias
            ALTER COLUMN slug DROP NOT NULL;

        ALTER TABLE public.app_alias
            ADD CONSTRAINT app_alias_kind_fields_check CHECK (
                (kind = 'generated' AND slug IS NOT NULL AND verification_state = 'verified' AND verification_token IS NULL)
                OR
                (kind = 'custom' AND slug IS NULL AND verification_token IS NOT NULL)
            ),
            ADD CONSTRAINT app_alias_verified_at_check CHECK (
                kind = 'generated' OR ((verification_state = 'verified') = (verified_at IS NOT NULL))
            ),
            ADD CONSTRAINT app_alias_unverified_state_check CHECK (
                kind <> 'custom' OR verification_state = 'verified' OR state IN ('unbound', 'withdrawn')
            );

        -- Replace blanket UNIQUE(hostname) with split uniqueness:
        -- - generated aliases keep permanent hostname uniqueness (plus hostname_reservation)
        -- - custom domains enforce uniqueness only on verified, non-withdrawn rows so pending
        --   unverified claims never block competing organizations, plus one active claim per app.
        ALTER TABLE public.app_alias
            DROP CONSTRAINT app_alias_hostname_key;

        CREATE UNIQUE INDEX app_alias_generated_hostname_idx
            ON public.app_alias(hostname)
            WHERE kind = 'generated';

        CREATE UNIQUE INDEX app_alias_custom_verified_active_idx
            ON public.app_alias(hostname)
            WHERE kind = 'custom' AND verification_state = 'verified' AND state <> 'withdrawn';

        CREATE UNIQUE INDEX app_alias_custom_app_active_idx
            ON public.app_alias(app_id, hostname)
            WHERE kind = 'custom' AND state <> 'withdrawn';

        CREATE INDEX app_alias_custom_hostname_gen_idx
            ON public.app_alias(hostname, reserved_generation DESC)
            WHERE kind = 'custom';

        -- Allow unbound custom domains (which never wrote a router route) to transition directly
        -- to 'withdrawn' with committed_generation = 0, while keeping committed_generation > 0
        -- required for withdrawn generated aliases.
        DO $$
        DECLARE
            constraint_name text;
        BEGIN
            SELECT conname INTO constraint_name
            FROM pg_constraint
            WHERE conrelid = 'public.app_alias'::regclass
              AND contype = 'c'
              AND pg_get_constraintdef(oid) LIKE '%withdrawn%'
              AND pg_get_constraintdef(oid) LIKE '%committed_generation > 0%';
            IF constraint_name IS NOT NULL THEN
                EXECUTE format('ALTER TABLE public.app_alias DROP CONSTRAINT %I', constraint_name);
            END IF;
        END
        $$;

        ALTER TABLE public.app_alias
            ADD CONSTRAINT app_alias_withdrawn_state_check CHECK (
                state <> 'withdrawn'
                OR (target_deployment_id IS NULL AND (kind = 'custom' OR committed_generation > 0))
            );

        -- Skip permanent hostname_reservation enforcement for reclaimable custom domains.
        CREATE OR REPLACE FUNCTION public.deployment_check_reservations(kind text, resource_id uuid)
        RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog AS $function$
        DECLARE
            expected_host text;
            expected_app text;
            expected_org text;
            expected_retired boolean;
            alias_kind text;
        BEGIN
            CASE kind
                WHEN 'deployment' THEN
                    SELECT hostname, app_name, organization_id, desired_state = 'deleted'
                    INTO expected_host, expected_app, expected_org, expected_retired
                    FROM public.deployment WHERE id = resource_id;
                WHEN 'alias' THEN
                    SELECT hostname, organization_id, state = 'withdrawn', app_alias.kind
                    INTO expected_host, expected_org, expected_retired, alias_kind
                    FROM public.app_alias WHERE id = resource_id;
                    IF alias_kind = 'custom' THEN
                        RETURN;
                    END IF;
                ELSE
                    RAISE EXCEPTION 'unknown reservation owner kind' USING ERRCODE = '23514';
            END CASE;
            IF expected_host IS NULL OR NOT EXISTS (
                SELECT FROM public.hostname_reservation
                WHERE hostname = expected_host AND owner_kind = kind
                  AND owner_id = resource_id AND organization_id = expected_org
            ) THEN
                RAISE EXCEPTION 'owner and hostname reservation must match' USING ERRCODE = '23514';
            END IF;
            IF kind <> 'alias' AND NOT EXISTS (
                SELECT FROM public.app_name_reservation
                WHERE app_name = expected_app AND owner_kind = kind
                  AND owner_id = resource_id AND organization_id = expected_org
            ) THEN
                RAISE EXCEPTION 'owner and app name reservation must match' USING ERRCODE = '23514';
            END IF;
            IF NOT expected_retired AND (
                EXISTS (SELECT FROM public.hostname_reservation
                    WHERE hostname = expected_host AND released_at IS NOT NULL)
                OR EXISTS (SELECT FROM public.app_name_reservation
                    WHERE app_name = expected_app AND released_at IS NOT NULL)
            ) THEN
                RAISE EXCEPTION 'reservation release requires a retired owner' USING ERRCODE = '23514';
            END IF;
        END
        $function$;

        -- Protect kind, verification_token, and one-way verification_state on app_alias.
        CREATE OR REPLACE FUNCTION public.deployment_protect_owner() RETURNS trigger
        LANGUAGE plpgsql SET search_path = pg_catalog AS $function$
        BEGIN
            IF TG_OP = 'DELETE' THEN
                RAISE EXCEPTION 'resource identity history is permanent' USING ERRCODE = '23514';
            END IF;
            IF ROW(NEW.id, NEW.organization_id, NEW.app_id, NEW.hostname)
                IS DISTINCT FROM ROW(OLD.id, OLD.organization_id, OLD.app_id, OLD.hostname) THEN
                RAISE EXCEPTION 'resource identity is immutable' USING ERRCODE = '23514';
            END IF;
            IF TG_TABLE_NAME = 'deployment' THEN
                IF ROW(NEW.artifact_id, NEW.spa, NEW.app_name, NEW.requested_by, NEW.created_at)
                    IS DISTINCT FROM ROW(OLD.artifact_id, OLD.spa, OLD.app_name, OLD.requested_by, OLD.created_at)
                   OR NEW.fence < OLD.fence THEN
                    RAISE EXCEPTION 'deployment identity and fence are immutable or monotonic' USING ERRCODE = '23514';
                END IF;
                IF OLD.status IN ('succeeded', 'failed', 'cancelled')
                   AND ROW(NEW.status, NEW.image_tag, NEW.image_id, NEW.finished_at)
                       IS DISTINCT FROM ROW(OLD.status, OLD.image_tag, OLD.image_id, OLD.finished_at) THEN
                    RAISE EXCEPTION 'completed deployment cannot be redeployed or rewritten' USING ERRCODE = '23514';
                END IF;
                IF OLD.desired_state = 'deleted' AND NEW.desired_state <> 'deleted' THEN
                    RAISE EXCEPTION 'deleted deployment cannot be reactivated' USING ERRCODE = '23514';
                END IF;
                IF OLD.desired_state = 'deleting' AND NEW.desired_state = 'active' THEN
                    RAISE EXCEPTION 'deployment deletion cannot be cancelled' USING ERRCODE = '23514';
                END IF;
            ELSE
                IF ROW(NEW.kind, NEW.slug, NEW.verification_token, NEW.created_by, NEW.created_at)
                    IS DISTINCT FROM ROW(OLD.kind, OLD.slug, OLD.verification_token, OLD.created_by, OLD.created_at)
                   OR (OLD.verification_state = 'verified' AND NEW.verification_state <> 'verified')
                   OR NEW.reserved_generation < OLD.reserved_generation
                   OR NEW.committed_generation < OLD.committed_generation
                   OR (NEW.target_deployment_id IS DISTINCT FROM OLD.target_deployment_id
                       AND NEW.committed_generation <= OLD.committed_generation)
                   OR (OLD.state = 'withdrawn' AND NEW.state <> 'withdrawn') THEN
                    RAISE EXCEPTION 'alias identity, generations and withdrawal are fenced' USING ERRCODE = '23514';
                END IF;
            END IF;
            RETURN NEW;
        END
        $function$;
    `.execute(db);
}
