# Hierarchical Runtime Settings and Policy Hooks

Status: **proposed design** (2026-12-24). Settled design choices confirmed by the
user; awaiting plan approval before implementation.

## Problem and constraints

Launchpad currently configures runtime limits and operational behavior through
process environment variables parsed in
`packages/services/src/app-routing-config.ts` and
`packages/services/src/controller-config.ts` (for example
`LAUNCHPAD_MAX_DEPLOYMENTS_PER_APP`). Changing those values requires restarting
processes and applies uniformly across every organization, project, and app.

We need a runtime settings mechanism that:

1. Supports four hierarchical override levels above environment defaults:
   `global` (Launchpad instance) → `organization` → `project` → `app`.
2. Allows each setting to declare which levels it applies to (e.g. global-only,
   organization-only, app-only, or inheritable across all four levels).
3. Overrides environment-level settings at runtime without process restarts.
4. Enforces **monotonic narrowing** and **delegation**: operators (and parent
   scopes) decide whether lower scopes may change a setting, and when allowed,
   lower scopes may only stay within parent bounds (for example, lowering a
   numeric maximum, never raising it).
5. Supports **pluggable eligibility/entitlement policies** (such as future
   subscription plans) that can hide, lock, dynamically bound, or disable a
   setting for a given scope even when it is globally enabled — without coupling
   billing or plan tables into core Launchpad.

### Hard constraints

- **Boot-only infrastructure stays env-only.** Process startup secrets, database
  URLs, `LAUNCHPAD_BASE_URL`, `LAUNCHPAD_APPS_DOMAIN`, and TLS key paths are
  never registered as runtime settings.
- **Operator/tenant boundary preserved**
  (`docs/decisions/organization-roles-and-operator-access.md`): the instance
  operator manages `global` settings and gains no automatic access inside any
  organization.
- **Clear separation from `app_setting` (settled):**
    - `app_setting` (`ConfigurationService`, `docs/decisions/configuration-service.md`)
      is reserved for **instance/ops internals** of the Launchpad binary itself
      (e.g. `development` email-verification bypass): flat instance-only, edited
      via DB/env/admin CLI only, **never exposed over HTTP**, no scoping or policy
      engine. It remains untouched.
    - `runtime_setting` + `runtime_setting_meta` (`SettingsService`) is for
      **hierarchical product/tenant settings** (`global → organization → project → app`):
      API/UI-exposed, bounded, delegated, policy-gated, and audited.
- **Hard code-side safety guards for built-in settings:** Even though
  `runtime_setting_meta.value_schema` drives dynamic validation via
  `z.fromJSONSchema()`, built-in code consumers still enforce hard code-side
  type and safety bounds (e.g. `1..1000` for `deployments.maxPerApp`) so a
  weakened DB metadata row cannot compromise system safety.

---

## Proposed design

### 1. Scope model

```text
built-in default
  └─ environment variable          (process boot fallback; immutable at runtime)
       └─ global                   (Launchpad instance — instance operator)
            └─ organization        (tenant — org admin / owner)
                 └─ project        (project — org admin / owner)
                      └─ app       (app — org admin / owner)
```

```ts
export type SettingScopeLevel = "global" | "organization" | "project" | "app";

export type SettingScopeRef =
    | { level: "global" }
    | { level: "organization"; organizationId: string }
    | { level: "project"; organizationId: string; projectId: string }
    | { level: "app"; organizationId: string; projectId: string; appId: string };
```

### 2. DB-backed metadata (`runtime_setting_meta`) + `z.fromJSONSchema()`

Every runtime setting is described by a row in `runtime_setting_meta`,
referenced by `runtime_setting.key` via foreign key:

- `key`: stable namespaced identifier (e.g. `deployments.maxPerApp`,
  `deployments.autoEvictOnMax`).
- `label`, `description`, `category`, `ui_hints` (`jsonb`, e.g. unit, display
  order, widget hint): UI/CLI/MCP presentation metadata.
- `value_schema` (`jsonb`): standard JSON Schema (restricted to a safe local-only
  subset — no external `$ref`), compiled into a Zod validator at runtime via
  Zod v4's `z.fromJSONSchema(meta.value_schema)` (memoized by `(key, updated_at)`).
  Specialized UI inputs (e.g. `{ widget: "duration" }`, `{ unit: "deployments" }`)
  live in `ui_hints`.
- `allowed_scopes`: non-empty subset of
  `["global", "organization", "project", "app"]`.
- `constraint_kind`: monotonic narrowing rule for child scopes:
    - `max`: child value `<= effectiveParentCeiling` (e.g. `deployments.maxPerApp`).
    - `min`: child value `>= effectiveParentFloor` (e.g. minimum retention).
    - `boolean-disable-only`: child may only turn `true → false`.
    - `none`: any schema-valid value when `child_policy = "editable"` (including
      freely toggleable booleans like `deployments.autoEvictOnMax`).
- `default_value` (`jsonb`), `env_var` (nullable text), and
  `default_child_policy` (`'hidden' | 'locked' | 'editable'`, defaulting to
  `'locked'` for sensitive settings).

Built-in Launchpad settings are seeded into `runtime_setting_meta` via
forward-only migrations, and their consuming services register a thin typed
guard (`KNOWN_SETTING_GUARDS` in `packages/services/src/settings/known.ts`) for
compile-time TypeScript types, env-var parsing, and hard safety bounds. Future
external/plugin settings can be added directly to `runtime_setting_meta` and
work automatically through `z.fromJSONSchema()`, introspection, clamping, and
policy hooks without deploying core Launchpad changes.

### 3. Bounds model, richer `child_policy`, and read-time clamping

Each stored row in `runtime_setting` at a scope level holds:

- `value` (`jsonb`, nullable): the override value at this scope (`null` means
  "inherit parent value while still setting a `child_policy`").
- `child_policy` (`'hidden' | 'locked' | 'editable'`, nullable): controls how
  immediate and descendant child scopes interact with this setting (`null`
  inherits the parent's effective `child_policy`, rooted at
  `meta.default_child_policy`):
    - **`hidden`**: setting is hidden from descendant scopes (`visible: false`,
      `editable: false`, stored descendant overrides ignored at runtime).
    - **`locked`**: setting is visible read-only to descendant scopes
      (`visible: true`, `editable: false`, stored descendant overrides ignored at
      runtime, `reason: "locked_by_parent"`).
    - **`editable`**: descendant scopes may view and override within parent bounds
      (subject to role authz and `SettingPolicyProvider`).

**Monotonic narrowing of both values and `child_policy`:**

- `child_policy` narrows monotonically (`editable` → `locked` → `hidden`): a
  child scope may tighten policy for its own descendants (e.g. Org sets
  `locked` or `hidden` for Projects/Apps), but can never widen a parent's
  `locked` or `hidden` policy back to `editable`.
- For `constraint_kind = 'max'`: the parent's **effective value** is the upper
  bound (`max`) for every child scope. A child may only set a value
  `<= parentValue` (and within `value_schema` / system bounds).
- For `constraint_kind = 'min'`: the parent's effective value is the lower
  bound (`min`).
- For `constraint_kind = 'boolean-disable-only'`: if the parent's effective
  value is `false`, children cannot set `true`.

**Write-time vs. read-time enforcement:**

- **Write time:** `setRuntimeSetting` loads `runtime_setting_meta`, compiles/gets
  the cached `z.fromJSONSchema(meta.value_schema)` validator, resolves the
  parent chain, runs policy providers, verifies `editable === true`, and checks
  that the requested `value` fits within parent bounds and `child_policy` does
  not widen parent policy. Out-of-bounds writes fail with `400 invalid`
  (reporting active `{ min, max }` bounds); non-editable writes fail with
  `403 forbidden` (or `404` for non-members).
- **Read time (clamping):** If an ancestor later lowers a `max` cap (e.g.
  global lowers `deployments.maxPerApp` from `20` to `10`), an app with a saved
  override of `15` **immediately resolves to `10`** (`effectiveValue = 10`,
  `configuredValue = 15`, `clamped = true`) without cascading destructive
  updates to child rows. If global later raises the cap back to `20`, the app's
  intent (`15`) remains intact unless the app admin changed it.

### 4. Pluggable eligibility / entitlement policy hook (`SettingPolicyProvider`)

```ts
export interface SettingPolicyContext {
    readonly settingKey: SettingKey;
    readonly scope: SettingScopeRef;
    readonly principal?: Principal;
}

export interface SettingPolicyDecision {
    readonly visible: boolean; // shown in UI/API introspection
    readonly editable: boolean; // caller/scope may mutate it
    readonly enabled: boolean; // stored override is honored at runtime
    readonly maxBound?: number; // optional dynamic upper bound (e.g. plan tier)
    readonly minBound?: number; // optional dynamic lower bound
    readonly reason?: string; // stable code: "locked_by_parent" | "plan_required" | ...
    readonly reasonMessage?: string; // human-readable explanation
}

export interface SettingPolicyProvider {
    readonly id: string;
    evaluate(
        ctx: SettingPolicyContext,
    ): Promise<Partial<SettingPolicyDecision>> | Partial<SettingPolicyDecision>;
}
```

**Composition (fail-closed intersection):**

1. Built-in `ScopeDelegationPolicy` — enforces `allowed_scopes` and ancestor
   `child_policy` (`hidden` / `locked` / `editable`).
2. Built-in `AuthorizationPolicy` — enforces `Principal` permissions
   (`instanceRole === "operator"` for `global`; `settings:manage` for org/project/app).
3. Optional injected external providers (default `[]`), such as a future
   `PlanEntitlementPolicy`.

Decisions combine conservatively across all providers:

- `visible = every(d.visible ?? true)`
- `editable = visible && every(d.editable ?? true)`
- `enabled = every(d.enabled ?? true)`
- `maxBound = min(...defined maxBounds)` / `minBound = max(...defined minBounds)`
- First failing provider supplies `reason` and `reasonMessage`.

**Why `enabled` is separate from `editable`:** When an organization subscribes
to a paid plan, overrides a setting, and later downgrades, a plan provider
returns `{ visible: true, editable: false, enabled: false, reason: "plan_required" }`.
Runtime resolution ignores the stored override and falls back to the parent/env
default immediately without deleting the tenant's saved configuration.

### 5. PostgreSQL storage (`runtime_setting_meta` & `runtime_setting`)

Additive forward-only migration (`packages/database/src/migrations/`):

```sql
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
```

- Follows Launchpad's composite FK convention so a row can never cross
  organizations, projects, or apps.
- `runtime_setting.key` references `runtime_setting_meta(key)` (`ON DELETE RESTRICT`)
  so invalid keys cannot be inserted and active overrides cannot be orphaned.
- Setting both `value` and `child_policy` back to `null` (reset) deletes the
  `runtime_setting` row.
- Every upsert and delete records an `audit_event` with `actor`, `action`
  (`setting.updated` / `setting.reset`), `target_type` (`runtime_setting`),
  `target_id` (scope + key), `organization_id` (null for `global`), and `detail`
  (old/new values and `child_policy`).

### 6. Resolution algorithm

Given a target `SettingScopeRef` (e.g. an `app`) and optional requested keys:

1. Fetch matching `runtime_setting_meta` rows and all `runtime_setting` rows
   along the ancestry chain (`global`, `organization`, `project`, `app`).
2. For each metadata entry:
    - Compile/fetch the cached Zod validator from `z.fromJSONSchema(meta.value_schema)`
      (plus any code-side safety guard for built-in keys).
    - Start from `env[meta.env_var]` (if present and valid) else
      `meta.default_value`, with `source = env ? "env" : "default"`,
      `bounds` extracted from `value_schema` / code guard, and
      `effectiveChildPolicy = meta.default_child_policy`.
    - Walk each ancestor level `L` in `["global", "organization", "project", "app"]`
      up to the target scope, skipping levels not in `meta.allowed_scopes`:
      a. Evaluate `policyProviders` for `(key, scope_L)`.
      b. Intersect `bounds` with any `policy.maxBound` / `policy.minBound`, and
      immediately clamp `effectiveValue` against `bounds` even if `row_L` has
      no stored `value` (so a plan policy's `maxBound` caps inherited global
      defaults for tenants with no saved override rows).
      c. If `row_L?.value !== undefined` and `policy.enabled` and
      (`L === "global"` || `effectiveChildPolicy === "editable"`):
        - Validate `row_L.value` against the compiled Zod validator (corrupt
          values log a warning and are ignored rather than crashing the request).
        - Clamp against `bounds`; update `effectiveValue`, `source = L`,
          `clamped`.
          d. Narrow `bounds` for child scopes using `meta.constraint_kind` and the
          now-effective value at `L`.
          e. Narrow `effectiveChildPolicy` for child scopes:
          `narrowPolicy(effectiveChildPolicy, row_L?.child_policy)` using
          `editable > locked > hidden` (at `global`, `row_global?.child_policy ?? meta.default_child_policy`
          sets the root child policy).
3. Expose two service methods:
    - `resolveEffectiveSettings(db, env, scope, keys, policyProviders)` — fast
      typed map used on hot paths like `createDeployment` (accepts a Kysely
      transaction `trx` so resolution runs inside the same transaction/lock).
    - `inspectSettings(db, env, principal, scope, policyProviders)` — full
      introspection payload for API/CLI/UI returning `meta` (`key`, `label`,
      `description`, `category`, `valueSchema`, `uiHints`, `allowedScopes`,
      `constraintKind`), `effectiveValue`, `configuredValue`, `inheritedValue`,
      `source`, `bounds`, `clamped`, `visible`, `editable`, `childPolicy`,
      `effectiveChildPolicy`, `lockReason`, and `lockMessage`. Filters out
      settings with `visible === false` for non-global scopes.

### 7. Authorization and HTTP API surface

**Authorization (`packages/services/src/authorization.ts` — settled):**

- `global` scope: requires `principal.instanceRole === "operator"`. API keys
  never carry the operator flag.
- `organization`, `project`, `app` scopes:
    - Add `settings:read` to `viewer`, `deployer`, `admin`, `owner` (and
      `API_KEY_SCOPES`).
    - Add `settings:manage` to `admin` and `owner` only (and `API_KEY_SCOPES`,
      respecting `api_key.project_ids` for project and app scopes).
    - Non-members receive `404 Not Found` (existing org isolation rule).

**HTTP endpoints (`apps/controller/src/server/api.ts`):**

- `GET /api/v1/settings` & `PATCH /api/v1/settings/{key}` & `DELETE /api/v1/settings/{key}` — `global` (operator).
- `GET /api/v1/organizations/{orgId}/settings` (+ `PATCH`/`DELETE` `/{key}`) — `organization`.
- `GET /api/v1/organizations/{orgId}/projects/{projectId}/settings` (+ `PATCH`/`DELETE` `/{key}`) — `project`.
- `GET /api/v1/organizations/{orgId}/projects/{projectId}/apps/{appId}/settings` (+ `PATCH`/`DELETE` `/{key}`) — `app`.

`PATCH` body: `{ value?: unknown | null, childPolicy?: "hidden" | "locked" | "editable" | null }`.
`DELETE` resets the override row at that scope (reverting to inherited value).

### 8. Initial 12-setting catalog & auto-eviction semantics

| Category           | Key                             | Allowed scopes                             | Type / bounds       | Constraint | Env fallback                              | Default         | Default `child_policy` |
| ------------------ | ------------------------------- | ------------------------------------------ | ------------------- | ---------- | ----------------------------------------- | --------------- | ---------------------- |
| **Deployments**    | `deployments.maxPerApp`         | `global`, `organization`, `project`, `app` | int `1..1000`       | `max`      | `LAUNCHPAD_MAX_DEPLOYMENTS_PER_APP`       | `20`            | `locked`               |
| **Deployments**    | `deployments.autoEvictOnMax`    | `global`, `organization`, `project`, `app` | boolean             | `none`     | `LAUNCHPAD_AUTO_EVICT_ON_MAX_DEPLOYMENTS` | `false`         | `locked`               |
| **Deployments**    | `deployments.maxPerOrg`         | `global`, `organization`                   | int `1..100000`     | `max`      | `LAUNCHPAD_MAX_DEPLOYMENTS`               | `100`           | `locked`               |
| **Deployments**    | `deployments.defaultTtlSeconds` | `global`, `organization`, `project`, `app` | int `1..31536000`   | `max`      | `LAUNCHPAD_DEFAULT_TTL`                   | `604800` (7d)   | `locked`               |
| **Deployments**    | `deployments.maxTtlSeconds`     | `global`, `organization`, `project`, `app` | int `1..31536000`   | `max`      | `LAUNCHPAD_MAX_TTL`                       | `2592000` (30d) | `locked`               |
| **Apps**           | `apps.maxPerOrg`                | `global`, `organization`                   | int `1..100000`     | `max`      | `LAUNCHPAD_MAX_APPS`                      | `10`            | `locked`               |
| **Aliases**        | `aliases.maxPerApp`             | `global`, `organization`, `project`, `app` | int `1..1000`       | `max`      | `LAUNCHPAD_MAX_ALIASES_PER_APP`           | `5`             | `locked`               |
| **Aliases**        | `aliases.maxPerOrg`             | `global`, `organization`                   | int `1..100000`     | `max`      | `LAUNCHPAD_MAX_ALIASES`                   | `50`            | `locked`               |
| **Custom domains** | `customDomains.maxPerApp`       | `global`, `organization`, `project`, `app` | int `1..1000`       | `max`      | `LAUNCHPAD_MAX_CUSTOM_DOMAINS_PER_APP`    | `5`             | `locked`               |
| **Custom domains** | `customDomains.maxPerOrg`       | `global`, `organization`                   | int `1..100000`     | `max`      | `LAUNCHPAD_MAX_CUSTOM_DOMAINS`            | `50`            | `locked`               |
| **Retention**      | `retention.rollbackSeconds`     | `global`                                   | int `1..2592000`    | `none`     | `LAUNCHPAD_ROLLBACK_RETENTION`            | `604800` (7d)   | `hidden`               |
| **Retention**      | `retention.artifactSeconds`     | `global`                                   | int `3600..7776000` | `none`     | `LAUNCHPAD_ARTIFACT_RETENTION`            | `604800` (7d)   | `hidden`               |

Cross-setting runtime invariants enforced by consuming services:

- `deployments.defaultTtlSeconds` is clamped to `<= effective(deployments.maxTtlSeconds)` when creating a deployment.
- Both per-app and per-org limits (`maxPerApp` and `maxPerOrg`) are checked independently; whichever is tighter applies.

Phase 2 candidates (deferred): `artifacts.maxUploadBytes`, `artifacts.maxExpandedBytes`, `artifacts.maxPerOrg`, and per-org plan-gated feature toggles such as `customDomains.enabled`.

**Auto-eviction inside `createDeployment` (`packages/services/src/deployments.ts` — settled):**
Inside the existing `withModelMutation` transaction and `app` row `FOR UPDATE`
lock:

1. Resolve `{ "deployments.maxPerApp", "deployments.maxPerOrg", "deployments.autoEvictOnMax", "deployments.defaultTtlSeconds", "deployments.maxTtlSeconds" }`
   for the app using `trx`.
2. **When `autoEvictOnMax === false` (default / unconfigured parity):**
    - Preserve existing counting behavior: count `desired_state <> 'deleted'`
      (which includes `'deleting'`) against both `deployments.maxPerApp` and
      `deployments.maxPerOrg`. If either limit is reached → `409 Conflict`.
    - This guarantees 100% behavior parity with current env-var deployments when
      no `runtime_setting` rows exist.
3. **When `autoEvictOnMax === true`:**
    - Count **active** deployments (`desired_state = 'active'`) and **deleting**
      deployments (`desired_state = 'deleting'`) for both `app_id` and
      `organization_id`.
    - Compute `neededEvictions = Math.max(0, appActiveCount - effectiveMaxPerApp + 1)`.
        - If `neededEvictions === 0` and `orgActiveCount >= effectiveMaxPerOrg` →
          `409 Conflict` ("This organization has too many deployments." — eviction
          is scoped to the target app and never evicts another app's deployments).
        - If `neededEvictions > 0`:
            - Enforce a per-request batch cap (`neededEvictions <= MAX_EVICTIONS_PER_DEPLOY`,
              e.g. `5`); if exceeded → `409 Conflict`.
            - Reserve deleting-backlog capacity for the **entire batch** before
              queueing any deletion: verify both
              `appDeletingCount + neededEvictions <= appDeletingBacklogCap` (e.g.
              `Math.max(effectiveMaxPerApp, 20)`) and
              `orgDeletingCount + neededEvictions <= orgDeletingBacklogCap` (e.g.
              `Math.max(effectiveMaxPerOrg, 100)`). If either projected backlog would
              exceed its cap → `409 Conflict` ("Too many deployments are pending
              deletion; wait for cleanup to complete.").
            - Select up to `neededEvictions` **oldest eligible** deployments for
              `app_id`:
                - `desired_state = 'active'`
                - `status IN ('succeeded', 'failed', 'cancelled')`
                - Not pinned (`!isDeploymentPinned(trx, d.id)` — no `app_alias` target
                  and no open `promotion_operation` reference)
                - Ordered by `created_at ASC, id ASC`, locked `FOR UPDATE SKIP LOCKED`.
            - If fewer than `neededEvictions` eligible deployments exist (e.g. active
              deployments are pinned) → `409 Conflict` without queueing partial
              deletions ("This app has reached its active deployment limit and
              existing deployments are pinned.").
            - Queue deletions for the selected batch in the same transaction: insert
              `deployment_deletion_operation` with `reason = 'evicted'` (extending
              the `reason` check constraint on `deployment_deletion_operation`), set
              `deployment.desired_state = 'deleting'`, append deployment events, and
              write `audit_event` (`deployment.eviction-queued`).
    - Re-verify `orgActiveCount - evictedCount < effectiveMaxPerOrg` (because
      evicted rows transitioned from `'active'` to `'deleting'`, they free a slot
      in both `maxPerApp` and `maxPerOrg`; if other apps still fill
      `effectiveMaxPerOrg`, roll back the transaction and return `409 Conflict`),
      then admit the new deployment immediately.

---

## Worked example (acceptance fixture)

- **Happy path:**
    1. Env has `LAUNCHPAD_MAX_DEPLOYMENTS_PER_APP=20`. No `runtime_setting` rows
       exist; app `web` resolves `maxPerApp = 20 (source: env)`,
       `autoEvictOnMax = false (source: default)`, `editable = false` for org
       admins.
    2. Operator sets `global` `deployments.maxPerApp = 10`,
       `childPolicy = "editable"`, and `deployments.autoEvictOnMax = true`,
       `childPolicy = "editable"`.
    3. Org A admin sets `organization` `deployments.maxPerApp = 5`,
       `childPolicy = "editable"`. Project P admin sets `project`
       `deployments.maxPerApp = 3`, `childPolicy = "editable"`.
    4. App `web` admin tries to set `deployments.maxPerApp = 4` → rejected
       (`400`, max allowed is `3`). Sets `deployments.maxPerApp = 2` → succeeds.
    5. App `web` creates deployments `D1` (succeeded) and `D2` (succeeded,
       promoted to alias `prod`). Creating `D3` triggers auto-eviction: `D2` is
       pinned and skipped; `D1` is marked `deleting` (`reason = 'evicted'`,
       `deployment_deletion_operation` queued); `D3` is admitted immediately.
- **Complexities:**
    - **Parent lowers cap after child saved override:** Operator lowers `global`
      `deployments.maxPerApp` from `10` to `1`. App `web` (saved `2`) now
      resolves `effectiveValue = 1`, `configuredValue = 2`, `clamped = true`.
    - **Pluggable policy provider (simulated plan gate):** A test
      `SettingPolicyProvider` returns `{ visible: true, editable: false, enabled: false, reason: "plan_required" }`
      for `deployments.autoEvictOnMax` on Org B. Org B cannot edit it, and a
      previously stored `true` row on Org B is ignored at runtime (resolves
      `false`) until the provider re-enables it.
    - **Parent tightens `child_policy`:** Org A sets `childPolicy = "locked"` on
      `deployments.maxPerApp` (Project P and App `web` overrides are ignored at
      runtime and shown read-only with `reason: "locked_by_parent"`). Setting
      `childPolicy = "hidden"` omits the setting from Project/App introspection
      entirely and ignores descendant overrides.
- **Edge cases:**
    - All active deployments are pinned by aliases/custom domains → `409 Conflict`,
      no deletion queued, no deployment created.
    - Worker is offline and deleting backlog cap is hit → `409 Conflict` prevents
      unbounded disk/DB growth.
    - Deployer or viewer attempts `PATCH` on org/project/app setting → `403`.
    - Non-member attempts `GET`/`PATCH` → `404`.
    - Project-restricted API key with `settings:manage` attempts to edit
      org-level setting or another project's setting → `403` / `404`.
    - Unknown key row in `runtime_setting` → ignored on read without error.

---

## Alternatives rejected

1. **Columns on `organization`, `project`, and `app` tables:** Rejected because
   every new setting would require schema migrations across multiple tables and
   could not cleanly carry per-scope delegation flags or reset-to-inherit
   semantics.
2. **Eager cascade mutation when a parent lowers a cap:** Rejected because it
   acquires broad multi-row locks, destroys tenant intent if a cap is lowered
   temporarily, and still cannot handle dynamic policy providers (like plan
   downgrades). Read-time clamping handles both uniformly.
3. **Baking subscription/plan tables into the settings schema:** Rejected
   because billing is out of scope; the `SettingPolicyProvider` interface keeps
   core Launchpad billing-agnostic while supporting visibility, editability,
   runtime enablement, and dynamic bounds.

---

## Failure modes, testing, and rollout

- **Stale/corrupt `jsonb` value in DB:** Validated through Zod on read; invalid
  rows are logged and skipped so a bad value never bricks deployments.
- **Concurrent eviction race:** Both `createDeployment` and
  `enqueueExpiredDeployments` lock `app` then `deployment` (`FOR UPDATE SKIP LOCKED`)
  and re-check `isDeploymentPinned`, preserving Launchpad's lock order.
- **Deleting backlog growth:** Bounded by the deleting-backlog safety cap when
  counting `desired_state = 'active'`.
- **Multi-slot deficit after lowering `maxPerApp`:** If an app already has 10
  active deployments and `maxPerApp` is lowered to 3, a single deploy evicts
  enough unpinned finished deployments (up to a bounded per-request cap, e.g.
  `5`) or returns `409` if still over limit so one HTTP request cannot trigger
  an unbounded eviction loop.
- **Rollout & undo:** Purely additive migration; with no rows in
  `runtime_setting`, behavior matches current env-var configuration 100%.
  Because Launchpad's schema gate (`packages/database/src/migrate.ts`) rejects
  migrations unknown to an older build, rolling back after applying
  `20261224_007_runtime_settings` requires either a matched pre-upgrade backup
  restore or a forward rollback build.
