# SaaS-ready instance roles, multi-operator governance, self-service orgs, and email verification

Status: accepted by the user on 2026-12-24. Amends
[organization-roles-and-operator-access.md](organization-roles-and-operator-access.md) and
[configurable-identity-provisioning.md](configurable-identity-provisioning.md).

## Context

Launchpad v1 enforced a single instance operator via a unique partial database index
(`user_single_operator_idx`), restricted organization creation solely to the operator,
had only binary instance roles (`user` | `operator`), and verified email addresses only
through organization invitations. Operating Launchpad as a multi-tenant SaaS requires
multiple operators, read-only operational visibility (`support`), optional self-service
workspace creation, account suspension (`disabled_at`), and standalone email verification
on public signup — without breaking self-hosted, single-operator, or offline defaults.

## Decision

1. **Multi-operator with configurable single-operator mode (`LAUNCHPAD_SINGLE_OPERATOR`):**
    - Drop `user_single_operator_idx` in migration `20261224_008_saas_users_and_roles`.
    - Enforce single-operator mode at the service layer when `LAUNCHPAD_SINGLE_OPERATOR=true`
      (default `false`), blocking promotion or re-enabling of a second active operator.
    - All operator role mutations, disables, and deletes serialize under a PostgreSQL
      transaction advisory lock and enforce two unconditional invariants:
        - At least one active (`disabled_at IS NULL`) `operator` must remain at all times.
        - An operator may not demote, disable, or delete themselves.
2. **Read-only `support` instance role (`user` | `support` | `operator`):**
    - Widen `user_role_check` to `('user', 'support', 'operator')`.
    - Define `canInstance(role, action)` in `packages/services/src/authorization.ts`.
    - `support` can read instance status (`GET /api/v1/status`), global runtime settings
      (`GET /api/v1/settings`), and user summaries (`GET /api/v1/users`), and cannot perform
      mutations or run GC. Neither `support` nor `operator` gains automatic access inside
      tenant organizations.
3. **Account suspension (`user.disabled_at`) and safe deletion:**
    - Add nullable `disabled_at timestamptz` to `"user"`.
    - Disabling a user atomically sets `disabled_at`, deletes active sessions and pending
      password-reset tokens, revokes all active API keys created by that user, and writes
      an audit event. Sign-in, password reset emails, session resolution, and API key
      authentication all reject disabled accounts.
    - Hard deletion (`DELETE /api/v1/users/{userId}`) preserves all `ON DELETE RESTRICT`
      provenance foreign keys and rejects users who are sole org owners, the last active
      operator, the caller, or referenced by historical records (`409 Conflict`), guiding
      operators to disable the account instead.
4. **Configurable self-service organization creation (`LAUNCHPAD_SELF_SERVICE_ORGS`):**
    - Default `false` (operator-only org creation, preserving self-hosted behavior).
    - When `true`, any authenticated, active, email-verified user session (never an API key)
      may create an organization and become its initial `owner`.
5. **Public signup email verification:**
    - When SMTP is configured, Better Auth sends a verification email on public signup
      and allows unverified users to resend verification mail.
    - Operator-provisioned accounts (`provisionUser`) remain unverified (`emailVerified: false`)
      and do not automatically trigger verification emails.

## Consequences

- `packages/services/src/authorization.ts` is the single source of truth for both
  organization actions (`can`) and instance actions (`canInstance`).
- All operator user mutations require a fresh operator session (≤ 15 minutes) and record
  structured `audit_event` rows.
- Once migration `20261224_008_saas_users_and_roles` is applied, rolling back to an earlier
  application release requires restoring the pre-upgrade database backup matching that release
  (`docs/upgrade.md`), because older builds reject unknown migrations with `503 schema-mismatch`.
