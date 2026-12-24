# Hierarchical runtime settings with DB-backed schema metadata

Date: 2026-12-24.
Status: **accepted and implemented**.
Related design: `docs/design/runtime-settings.md`.
Related plan: `docs/plans/runtime-settings.md`.

## Context and decision

Launchpad previously configured operational limits and feature defaults only through
process-wide `LAUNCHPAD_*` environment variables (`packages/services/src/controller-config.ts`).
Operators needed to override quotas, retention periods, and feature toggles across
`global → organization → project → app` scopes at runtime without restarts, while
letting higher scopes lock or hide settings from lower scopes and preparing for
future subscription-plan or quota policy hooks.

We decide:

1. **Four-scope hierarchy with single unified storage:** store overrides in
   `runtime_setting` (`scope_level` in `'global' | 'organization' | 'project' | 'app'`)
   with composite foreign keys back to `organization`, `project`, and `app` so scope
   ancestry is enforced by PostgreSQL, and partial unique indexes per scope level.
2. **DB-backed metadata + JSON Schema validated via Zod v4:** store setting metadata
   (`label`, `description`, `category`, `value_schema`, `allowed_scopes`,
   `constraint_kind`, `default_value`, `default_child_policy`, `env_fallback`) in
   `runtime_setting_meta`, seeded by forward-only migration `20261224_007_runtime_settings.ts`.
   Validate every write at runtime with Zod v4's `z.fromJSONSchema()` cached per
   `(key, updatedAt)` so schemas stay self-describing for UI/CLI/MCP consumers while
   staying browser-safe for PGlite mock mode.
3. **Monotonic `child_policy` (`hidden | locked | editable`) and read-time clamping:**
   higher scopes restrict lower scopes monotonically (`hidden < locked < editable`).
   Numeric ceilings (`max`), numeric floors (`min`), and `boolean-disable-only`
   constraints clamp lower-scope values at read time and reject out-of-bounds writes,
   so tightening a parent limit takes effect immediately without rewriting child rows.
4. **Pluggable `SettingPolicyProvider` hook:** expose a narrow policy-provider
   interface (`packages/services/src/settings/policy.ts`) that resolves optional
   external bounds/overrides (e.g. future billing or plan entitlements) before
   applying scope clamping, defaulting to a no-op provider.
5. **Opt-in deployment auto-eviction (`deployments.autoEvictOnMax`):** when
   enabled and a deployment exceeds `deployments.maxPerApp`, atomically enqueue
   oldest unpinned finished deployments for deletion (`reason = 'evicted'`) within
   the existing deletion backlog cap before rejecting with quota-exceeded.
6. **Least-privilege authorization & rollback safety:** introduce `settings:read`
   and `settings:manage` API key scopes; global scope is restricted to instance
   operators (with a fresh 15-minute session required for writes), while
   org/project/app scopes follow the organization role matrix and project-scoped
   API key boundaries. Because Launchpad's schema gate rejects migrations unknown
   to an older build, rolling back after applying `20261224_007_runtime_settings`
   requires either a matched pre-upgrade database restore or a forward rollback
   build rather than running a pre-007 binary against the migrated database.

## Alternatives rejected

- **Separate tables per scope (`org_setting`, `project_setting`, `app_setting`):**
  duplicates schema, constraints, and resolver SQL across four tables. A single
  `runtime_setting` table with scope-level check constraints and composite FKs
  keeps resolution to one query.
- **Hardcoded TypeScript-only metadata without DB catalog:** prevents dynamic
  inspection, UI schema rendering, and future operator/plugin-registered settings.
- **Eager cascading updates when a parent tightens a limit:** creates write
  amplification and destructive loss of child intent. Read-time clamping preserves
  child overrides while enforcing the tighter ceiling immediately.
