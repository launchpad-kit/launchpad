# Hierarchical Runtime Settings and Policy Hooks — Implementation Plan

Design document: [docs/design/runtime-settings.md](../design/runtime-settings.md).

## Assessment

- **Kind:** Large — spans `packages/database`, `packages/contracts`,
  `packages/services`, `apps/controller`, `packages/sdk`, `apps/cli`, `apps/mcp`,
  Dashboard UI, and docs.
- **Risk tier:** High (`docs/risk-overrides.md`: forward-only migrations,
  authorization matrix, production/deployment-affecting settings, and automatic
  deployment deletion/eviction).
- **Four questions:**
    1. _How much changes:_ New `runtime_setting` migration, typed settings
       registry, hierarchical resolver with read-time clamping, pluggable
       `SettingPolicyProvider` hook, `settings:read` / `settings:manage` actions,
       auto-eviction in `createDeployment`, HTTP/OpenAPI/SDK/CLI/MCP/UI surfaces.
    2. _How much is unknown:_ All four primary design choices are settled; minor
       details (exact `deployment_deletion_operation.reason` check constraint in
       `001_initial_schema.ts`, UI placement across Global/Org/Project/App views)
       will be verified before Slice 1/Slice 4.
    3. _How hard it is to undo:_ Migration is forward-only (rollback via matched
       backup restore), but empty `runtime_setting` preserves 100% of existing
       env-var behavior, so runtime impact is zero until settings are written.
    4. _People and time:_ Multi-slice delivery; independent High-risk review
       required before merge.
- **Execution shape:** Core schema, contracts, registry, resolver, and
  auto-eviction solo (Slices 1–2); API + clients/UI (Slices 3–4) can be split
  across bounded slices once HTTP contracts freeze; final integration checks and
  independent review in Slice 5.
- **Checks:** Targeted unit/integration tests per slice + full
  `omni run check test build` locally at integration.
- **What would move the work up / widen scope:** Adding billing/subscription
  storage, migrating `app_setting`, or exposing boot-only infra settings.

## Goal and Definition of Done

Provide a hierarchical runtime settings engine (`global` → `organization` →
`project` → `app`) that overrides environment-level defaults at runtime with
monotonic parent-as-ceiling bounds, explicit delegation, and a pluggable
`SettingPolicyProvider` hook, demonstrated end-to-end by `deployments.maxPerApp`
and `deployments.autoEvictOnMax`.

Done when the worked example in
[docs/design/runtime-settings.md](../design/runtime-settings.md#worked-example-acceptance-fixture)
passes as automated tests, all API/SDK/CLI/MCP/UI surfaces and docs are updated,
`omni run check test build` passes locally, and independent High-risk review
passes.

## Scope

- **In scope:**
    - `runtime_setting_meta` (JSON Schema via `z.fromJSONSchema()`, labels,
      descriptions, categories, allowed scopes, constraints, `default_child_policy`,
      `ui_hints`) and `runtime_setting` (per-scope `value`, monotonic
      `child_policy: 'hidden' | 'locked' | 'editable'`, composite FKs, partial
      unique indexes), plus `deployment_deletion_operation.reason` support for
      `'evicted'`.
    - `@launchpad-kit/contracts` schemas for settings values, metadata,
      introspection responses, and update payloads.
    - Metadata loader + cached `z.fromJSONSchema()` validator, code-side safety
      guards for built-in settings, hierarchical resolver with read-time clamping,
      `SettingPolicyProvider` composition, and audit logging in
      `@launchpad-kit/services`.
    - `settings:read` and `settings:manage` actions in `authorization.ts` +
      API-key scope support.
    - Initial 12 settings seeded in `runtime_setting_meta` and wired into
      services: Deployments (`maxPerApp`, `autoEvictOnMax` with active-only slot
      counting + deleting backlog safety cap, `maxPerOrg`, `defaultTtlSeconds`,
      `maxTtlSeconds`), Apps (`maxPerOrg`), Aliases (`maxPerApp`, `maxPerOrg`),
      Custom domains (`maxPerApp`, `maxPerOrg`), and global Retention
      (`rollbackSeconds`, `artifactSeconds`).
    - Controller HTTP endpoints + OpenAPI, SDK, CLI, MCP, Dashboard UI, and docs.
- **Out of scope:**
    - Subscription/billing/plan persistence or UI (only the
      `SettingPolicyProvider` hook is in scope).
    - Migrating or modifying the existing `app_setting` table /
      `ConfigurationService`.
    - Runtime overrides for boot-only infrastructure or secrets.
    - Live settings push to `apps/router`.

## Settled decisions and assumptions

- **Settled by user (2026-12-24):**
    1. **Bounds model:** Parent effective value is the ceiling (`child <= parent`
       for `max` constraints) with read-time clamping.
    2. **Richer `child_policy`:** `'hidden' | 'locked' | 'editable'` on
       `runtime_setting` (monotonic narrowing: children can tighten, never widen).
    3. **DB-backed metadata (`runtime_setting_meta`):** Stores `label`,
       `description`, `category`, `value_schema` (JSON Schema compiled via
       `z.fromJSONSchema()`), `allowed_scopes`, `constraint_kind`,
       `default_value`, `default_child_policy`, `env_var`, and `ui_hints`;
       `runtime_setting.key` references `runtime_setting_meta.key`.
    4. **Edit roles:** `instanceRole === "operator"` for `global`; `admin` and
       `owner` (`settings:manage`) for `organization`, `project`, and `app`;
       `viewer`+ (`settings:read`) for read access.
    5. **Auto-eviction slot accounting:** Count `desired_state = 'active'` against
       `maxPerApp` so queueing eviction admits the new deployment immediately,
       guarded by a separate deleting-backlog safety cap.
    6. **Existing `app_setting`:** Keep separate and untouched (instance/ops
       internals only; never HTTP-exposed).
- **Assumptions:**
    - `deployment_deletion_operation.reason` currently has a `CHECK` constraint
      allowing `'manual' | 'expired' | 'app-shutdown'`; Slice 1 migration will
      verify and extend it to include `'evicted'`.
    - No live infrastructure is needed for unit/service tests beyond existing
      PostgreSQL integration test harness.

## Impact

- `packages/database`: new forward-only migration `007_runtime_settings.ts`,
  Kysely table types, migration tests.
- `packages/contracts`: setting key/scope/constraint/introspection/patch Zod
  schemas, `API_KEY_SCOPES` addition (`settings:read`, `settings:manage`).
- `packages/services`: `settings/` module (`meta.ts`, `known.ts`, `policy.ts`,
  `resolver.ts`, `service.ts`), `authorization.ts`, `deployments.ts`, `apps.ts`,
  `aliases.ts`, `custom-domains.ts`, `artifact-gc.ts` / `deployment-retention.ts`,
  `index.ts`.
- `apps/controller`: `server/api.ts`, `server/openapi.ts`, `server/data.ts`,
  `lib/queries.ts`, Dashboard UI settings views (Global, Org, Project, App),
  mock store/API support.
- `packages/sdk`, `apps/cli`, `apps/mcp`: typed methods, commands, and tools
  for listing, updating, and resetting settings at each scope.
- `docs/`: `docs/deployments.md`, `docs/access.md`, `docs/patterns/README.md`.

## Steps

| Slice | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Depends on    | Check                                                                                                                                                                                                                                                             | Undo                                                                   |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| **1** | Forward-only DB migration (`runtime_setting_meta` + seeded built-in rows + `runtime_setting` with `child_policy` + indexes + `deployment_deletion_operation.reason` `'evicted'`), Kysely types, `@launchpad-kit/contracts` schemas, and `authorization.ts` (`settings:read`, `settings:manage`)                                                                                                                                                                                                                               | Plan approval | Migration spec + contracts/authz unit tests                                                                                                                                                                                                                       | Matched backup restore for DB; revert branch                           |
| **2** | Settings engine in `packages/services/src/settings/` (metadata loader + safe local-only JSON Schema check + cached `z.fromJSONSchema()` validator, built-in safety guards, `SettingPolicyProvider` composition, hierarchical resolver with monotonic `child_policy` and read-time clamping, CRUD + audit events) and wiring all 12 initial settings into `deployments.ts` (including active-only counting + deleting backlog cap for `autoEvictOnMax`), `apps.ts`, `aliases.ts`, `custom-domains.ts`, and global retention/GC | Slice 1       | Unit + Postgres integration tests covering the full worked example (inheritance, clamping, `hidden`/`locked`/`editable` narrowing, policy plug-in, dynamic `runtime_setting_meta` row, eviction skipping pinned deployments, backlog cap, authz, all 12 settings) | Revert service changes; empty `runtime_setting` preserves env behavior |
| **3** | Controller HTTP API + OpenAPI (`GET`/`PATCH`/`DELETE` at global/org/project/app scopes) + route/OpenAPI tests                                                                                                                                                                                                                                                                                                                                                                                                                 | Slice 2       | Controller API + OpenAPI spec tests                                                                                                                                                                                                                               | Revert controller routes                                               |
| **4** | Client surfaces: SDK methods, CLI commands (`launchpad settings ...`), MCP tools, and Dashboard UI settings panels (showing effective value, source, bounds, clamped badge, lock reason) + mock mode                                                                                                                                                                                                                                                                                                                          | Slice 3       | SDK, CLI, MCP, and controller UI tests                                                                                                                                                                                                                            | Revert client slices independently                                     |
| **5** | Update contributor/user docs (`docs/deployments.md`, `docs/access.md`, `docs/patterns/README.md`), distill lasting decisions into `docs/decisions/`, full local `omni run check test build`, and independent High-risk review (`security-review` + `code-review`)                                                                                                                                                                                                                                                             | Slices 1–4    | Full `omni run check test build` + independent review PASS                                                                                                                                                                                                        | Revert docs / hold merge                                               |

## Risks and guards

- **Privilege escalation across org/project/app or operator boundary:** Guarded
  by keeping `global` strictly `instanceRole === "operator"`, reusing
  `requireMembership` + `visible(restrictTo, projectId)` for org/project/app,
  and testing non-member (`404`), deployer (`403`), and project-restricted API
  key cases.
- **Evicting a pinned or active production deployment:** Guarded by locking
  `app` → `deployment` (`FOR UPDATE SKIP LOCKED`) and re-checking
  `isDeploymentPinned(trx, d.id)` in the same transaction before queueing
  deletion.
- **Unbounded deleting backlog if worker is down:** Guarded by a hard
  deleting-backlog safety cap on `desired_state = 'deleting'` rows per app.
- **Policy provider failure leaking privileged access:** Guarded by fail-closed
  composition (AND for `visible`/`editable`/`enabled`; intersection for bounds)
  and propagating provider errors rather than defaulting to allow.

## Status

- **Current:** Design and plan written; **awaiting explicit user approval**
  before starting Slice 1 (High-risk gate per `docs/guidelines/planning/agents.md`).
