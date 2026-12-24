# Plan: SaaS-Ready Instance Roles, Self-Service Orgs, Email Verification & Operator User Management

## Assessment (`swe-assess`)

- **Kind:** Large (upgraded from Medium after expanding scope to multi-operator support, read-only `support` instance role, configurable self-service organization creation, and public signup email verification — amends two accepted ADRs and spans database, auth, services, contracts, controller API, mock runtime, and UI)
- **Risk tier:** High (touches `packages/auth/**`, `packages/database/src/migrations/**`, `packages/services/src/{authorization,organizations,api-keys}.ts`, `apps/controller/src/server/{session,startup-settings}.ts`, and public `/api/v1` OpenAPI contracts — all Always High risk per `docs/risk-overrides.md`)
- **Four questions:**
    1. **How much changes:** One ADR (`docs/decisions/saas-instance-roles-and-self-service.md`), one forward-only DB migration (drops `user_single_operator_idx`, widens `user_role_check` to include `'support'`, adds `user.disabled_at`), auth config & hooks in `packages/auth`, instance-level authz matrix + user management + self-service org creation in `packages/services`, Zod contracts in `packages/contracts`, operator/support REST endpoints + OpenAPI + session guards in `apps/controller/src/server`, and `/operator/users` + email-verification UI in `apps/controller/src/routes`.
    2. **How much is unknown:** Moderate. Better Auth's `databaseHooks.session.create.before` + `emailVerification.sendVerificationEmail` interaction with `publicSignup` vs. `provisionUser` must be verified in unit/integration tests (especially ensuring `provisionUser` never auto-verifies or sends verification mail, and disabled users cannot sign in or request resets).
    3. **How hard to undo:** The migration drops a unique index, widens a CHECK constraint, and adds a nullable `disabled_at` column. Reverting code is straightforward as long as only one operator and no `support` rows exist; hard-deleting a user is irreversible (guarded to users with zero provenance records). Auth/authz defects carry high security impact.
    4. **Collaborators & time:** Solo implementation in 6 reviewable stages (with strict per-step checks), followed by `swe-self-review` and mandatory High-risk independent review gate (`swe-review` with fresh read-only reviewer(s)) before completion.
- **Main unknowns:**
    - Better Auth `databaseHooks.session.create.before` error handling and `emailVerification` hook behavior when SMTP is enabled vs. disabled.
    - Ensuring `apps/controller/src/mock/mock-auth.ts` stays in parity for `disabled_at`, `support` role, and `/operator/users`.
- **Execution shape:** Staged solo implementation along package boundaries (`ADR + DB` → `auth` → `contracts + services` → `controller API + OpenAPI` → `controller UI` → `full verification + High-risk independent review`).
- **Checks:** Targeted package tests per step, plus full `omni run check test build` and PostgreSQL integration tests once integrated.
- **What would move this up further:** Adding per-project human member roles, billing/plan enforcement, or CLI/SDK/MCP commands for user management (all explicitly out of scope here).

---

## Design & Security Contract

### 1. Decision Record (`docs/decisions/saas-instance-roles-and-self-service.md`)

Records the amendments to `docs/decisions/configurable-identity-provisioning.md` and `docs/decisions/organization-roles-and-operator-access.md`:

- Moves single-operator enforcement from a DB unique index to a configurable business-layer rule (`LAUNCHPAD_SINGLE_OPERATOR=true|false`, default `false`).
- Adds the read-only `support` instance role (`user` | `support` | `operator`) with zero automatic access inside tenant organizations.
- Adds configurable self-service organization creation (`LAUNCHPAD_SELF_SERVICE_ORGS=true|false`, default `false`) for verified, active users.
- Adds standalone signup email verification when SMTP is configured, while keeping operator-provisioned accounts unverified.

### 2. Schema migration (`packages/database/src/migrations/20261224_008_saas_users_and_roles.ts`)

Forward-only migration:

```sql
DROP INDEX IF EXISTS user_single_operator_idx;
ALTER TABLE "user" DROP CONSTRAINT IF EXISTS user_role_check;
ALTER TABLE "user" ADD CONSTRAINT user_role_check CHECK ("role" IN ('user', 'support', 'operator'));
ALTER TABLE "user" ADD COLUMN IF NOT EXISTS disabled_at timestamptz;
```

- Update `UserTable` in `packages/database/src/schema.ts`:
    - `role: "user" | "support" | "operator"`
    - `disabled_at: Date | null`
- Do **not** alter `auth-schema.ts` (frozen initial snapshot) and do **not** weaken any of the 11 `ON DELETE RESTRICT` foreign keys.

### 3. Instance-level Authorization Matrix (`packages/services/src/authorization.ts`)

Define `INSTANCE_ROLES = ["user", "support", "operator"] as const` in `packages/contracts` and an explicit instance-level matrix `canInstance(role, action)` in `packages/services/src/authorization.ts`:

| Action                                | `user` | `support` | `operator` |
| ------------------------------------- | :----: | :-------: | :--------: |
| `instance:status:read`                |   —    |     ✓     |     ✓      |
| `instance:users:read`                 |   —    |     ✓     |     ✓      |
| `instance:users:manage`               |   —    |     —     |     ✓      |
| `instance:settings:read`              |   —    |     ✓     |     ✓      |
| `instance:settings:manage`            |   —    |     —     |     ✓      |
| `instance:gc:run`                     |   —    |     —     |     ✓      |
| `instance:org:create` (for any owner) |   —    |     —     |     ✓      |

- Neither `support` nor `operator` gains any automatic access inside tenant organizations.
- API keys never carry `support` or `operator` privileges (`instanceRole: "user"`).

### 4. Multi-operator & Configurable Single-operator Mode

- New env flag in `packages/services/src/controller-config.ts` (parsed at startup in `startup-settings.ts`, default `false`):
    - `LAUNCHPAD_SINGLE_OPERATOR`: boolean (`true`/`false`, default `false`).
- Role-change invariants in `packages/services/src/users.ts` (serialized under a shared PostgreSQL transaction advisory lock `OPERATOR_ROLE_LOCK_KEY` — same lock key as `setupFirstOperator` so concurrent setup + promotion/demotion cannot race):
    1. **No self-demotion / self-disable / self-delete:** An operator cannot change their own role, disable themselves, revoke their own sessions via this endpoint, or delete themselves (`409 Conflict`).
    2. **At least 1 active operator invariant:** Before demoting an `operator` to `user`/`support`, disabling an `operator`, or deleting an `operator`, count active operators (`role = 'operator' AND disabled_at IS NULL`). If the count is `<= 1`, reject with `409 Conflict` ("At least one active operator must remain.").
    3. **Configurable single-operator mode:** When `singleOperatorMode === true`, promoting a non-operator to `operator` is rejected with `409 Conflict` if an active operator already exists.
    4. **Audit:** Every role change records `audit_event` (`action: "user.role_changed"`, detail `{ from, to }`).

### 5. Disabled Account Enforcement (Defense in Depth)

- **At disable time (single transaction under `OPERATOR_ROLE_LOCK_KEY` if target is operator):** Verify not self and not last active operator → set `user.disabled_at = now` → delete all rows in `"session"` → delete `reset-password:*` rows in `"verification"` → revoke all active `api_key` rows (`created_by = userId AND revoked_at IS NULL`) → insert `audit_event` (`action: "user.disabled"`).
- **At sign-in (`packages/auth/src/create-auth.ts`):** `databaseHooks.session.create.before` checks `"user".disabled_at` and throws `APIError("FORBIDDEN", { message: "This account has been disabled." })` when non-null. Also suppress `sendResetPassword` and `sendVerificationEmail` when `disabled_at` is non-null.
- **At request time (defense in depth):**
    - `apps/controller/src/server/session.ts` (`getCurrentUser`) and `apps/controller/src/server/api.ts` (session resolver): reject sessions whose user has `disabled_at != null`.
    - `packages/services/src/api-keys.ts` (`authenticateApiKey`): join `"user"` on `api_key.created_by` and require `"user".disabled_at IS NULL`.
    - `apps/controller/src/mock/mock-auth.ts`: reject sign-in and active sessions for disabled users.
- **Re-enabling (`enable`):** Sets `user.disabled_at = null` and records `audit_event` (`action: "user.enabled"`). Previously revoked sessions and API keys remain revoked. Note: if `singleOperatorMode === true` and the re-enabled user has `role === "operator"` while another active operator already exists, reject with `409 Conflict` (operator must demote one first).

### 6. Hard Deletion Rules (`DELETE /api/v1/users/{userId}`)

Inside a transaction (acquiring `OPERATOR_ROLE_LOCK_KEY` when target is an operator):

1. Lock `"user"` row (`FOR UPDATE`). If missing, return `404`.
2. Reject with `409 Conflict` if `user.id === caller.userId`.
3. If `user.role === "operator"`, verify at least one other active operator remains (`409 Conflict` otherwise).
4. Reject with `409 Conflict` if the user is the sole `owner` of any organization.
5. Delete active sessions and verification tokens, then attempt `DELETE FROM "user" WHERE id = $1`.
6. If PostgreSQL raises `23503` (FK violation from any of the 11 `ON DELETE RESTRICT` provenance tables), roll back cleanly and return `409 Conflict` guiding the operator to disable the account instead.
7. Otherwise record `audit_event` (`action: "user.deleted"`, detail with user email) and commit.

### 7. Configurable Self-Service Organization Creation

- New env flag in `packages/services/src/controller-config.ts` (default `false`):
    - `LAUNCHPAD_SELF_SERVICE_ORGS`: boolean (`true`/`false`, default `false`).
- Update `createOrganization(db, principal, input, options?: { selfServiceOrgs?: boolean })` in `packages/services/src/organizations.ts`:
    - **Operator (`canInstance(role, "instance:org:create")`):** Existing behavior unchanged — must supply `ownerEmail` (or defaults to another existing grantable user); operator does not become a member unless they name themselves.
    - **Non-operator when `selfServiceOrgs === true` (session only, never API key):** Allowed if the caller's user row has `emailVerified === true` and `disabled_at IS NULL`. `ownerEmail` is optional (if provided, must match the caller's own email; otherwise `403`). The caller becomes the organization's `owner`.
    - **Non-operator when `selfServiceOrgs === false`:** Existing `403 Forbidden` behavior unchanged.
- Expose `selfServiceOrgs` in `getFeaturesFn()` so `/` (`apps/controller/src/routes/index.tsx`) shows the "Create organization" form to verified non-operator users when enabled.

### 8. Public Signup Email Verification

- In `packages/auth/src/create-auth.ts`:
    - When `mailer` is configured, enable Better Auth's `emailVerification`:
        - `sendOnSignUp: true`
        - `autoSignInAfterVerification: false` (keeps session model explicit)
        - `sendVerificationEmail`: checks `user.disabled_at == null` and sends a link to `${config.baseUrl}/verify-email?token=${encodeURIComponent(token)}` (non-blocking, same error logging as `sendResetPassword`).
    - Operator provisioning (`provisionUser`) inserts directly into `"user"` with `emailVerified: false` and does **not** trigger verification mail (preserving the security contract).
- Add controller UI route `/verify-email` (`apps/controller/src/routes/verify-email.tsx`) that calls Better Auth's `/api/auth/verify-email?token=...` and displays success/error feedback with a link back to `/`.
- Expose `emailVerified` on `CurrentUser` (`apps/controller/src/server/session.ts`) and show a non-intrusive banner on `/` when `features.email && !user.emailVerified` with a "Resend verification email" button (`/api/auth/send-verification-email`).

### 9. REST API & Contracts (`packages/contracts` + `apps/controller/src/server/api.ts` + `openapi.ts`)

| Method   | Path                                     | Access                          | Purpose                                                                                                                                     |
| -------- | ---------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`    | `/api/v1/users`                          | `support` or `operator` session | Paginated list + optional `q` search (email/name) + `status` (`all`\|`active`\|`disabled`) + `role` (`all`\|`user`\|`support`\|`operator`). |
| `POST`   | `/api/v1/users`                          | Fresh `operator` session        | Provision a new `"user"` account (`email`, `name`, `password`, `emailVerified: false`).                                                     |
| `PATCH`  | `/api/v1/users/{userId}/role`            | Fresh `operator` session        | Change instance role (`user` \| `support` \| `operator`) with single-operator, ≥1 active operator, and no-self-demotion checks.             |
| `POST`   | `/api/v1/users/{userId}/reset-password`  | Fresh `operator` session        | Reset a user's password (revokes all sessions & API keys, audited).                                                                         |
| `POST`   | `/api/v1/users/{userId}/revoke-sessions` | Fresh `operator` session        | Force sign-out: deletes all sessions, pending reset tokens, and revokes all active API keys (audited).                                      |
| `POST`   | `/api/v1/users/{userId}/disable`         | Fresh `operator` session        | Suspend user (`disabled_at = now`), revoke all sessions/keys/reset tokens (audited).                                                        |
| `POST`   | `/api/v1/users/{userId}/enable`          | Fresh `operator` session        | Re-enable user (`disabled_at = null`, audited).                                                                                             |
| `DELETE` | `/api/v1/users/{userId}`                 | Fresh `operator` session        | Hard-delete user if not self, not last active operator, not sole org owner, and zero provenance references; else `409`.                     |

Also update `GET /api/v1/status` and `GET /api/v1/settings` to allow `support` role (`canInstance(role, "instance:status:read")` / `"instance:settings:read"`), while keeping `POST /api/v1/gc` and `PATCH`/`DELETE /api/v1/settings/*` strictly `operator`-only.

### 10. Operator & Support UI (`/operator/users`)

- New route `apps/controller/src/routes/operator.users.tsx` (path `/operator/users`), gated in `beforeLoad` to `user.role === "operator" || user.role === "support"`.
- Update `/operator` (`apps/controller/src/routes/operator.tsx`) to also allow `support` in read-only mode (hide "Run GC" button and pass `readOnly` / non-editable settings for `support`).
- Add **"Users"** (`group` icon, `/operator/users`) to the nav items in `index.tsx`, `operator.tsx`, and `operator.users.tsx` for both `operator` and `support`.
- Features on `/operator/users`:
    - Search input (`q`), status filter (`All` / `Active` / `Disabled`), role filter (`All` / `User` / `Support` / `Operator`), cursor pagination.
    - Table: User (name + email), Instance Role chip, Status chip (`Active` / `Disabled`), Email Verified chip, Active Sessions, Orgs, Created date, and Row Action Menu (shown only to `operator`: `Change role`, `Reset password`, `Revoke sessions & keys`, `Disable` / `Enable`, `Delete`).
    - "Provision user" dialog (`operator` only).
    - Confirmation dialogs for role change, password reset, revoke sessions, disable/enable, and delete (with clear inline error banners for fresh-session re-auth, last-operator/single-operator conflicts, and `409` provenance conflicts).
    - Operator's own row disables self-destructive actions in the UI (backed by server-side enforcement).

---

## Implementation Steps

1. **ADR & Database Migration:**
    - Write `docs/decisions/saas-instance-roles-and-self-service.md` (and link it from `configurable-identity-provisioning.md` and `organization-roles-and-operator-access.md`).
    - Add `packages/database/src/migrations/20261224_008_saas_users_and_roles.ts` and update `packages/database/src/schema.ts`.
    - Update migration tests if any assert exact index/constraint names.
2. **Auth Enforcement & Signup Email Verification (`packages/auth` + `apps/controller/src/mock`):**
    - Export shared `OPERATOR_ROLE_LOCK_KEY` (or reuse `SETUP_LOCK_KEY` from `setup.ts`).
    - Update `packages/auth/src/create-auth.ts`: `databaseHooks.session.create.before` disabled check, `emailVerification.sendVerificationEmail`, `sendResetPassword` disabled check, and `disabled_at` field mapping.
    - Add `revokeUserCredentials` in `packages/auth/src/recovery.ts`.
    - Update `apps/controller/src/mock/mock-auth.ts` for `disabled_at` and `support` role.
    - Add auth tests covering disabled sign-in rejection, signup verification mail (and non-verification of provisioned users), and credential revocation.
3. **Contracts, Config & Services (`packages/contracts` + `packages/services`):**
    - Add `INSTANCE_ROLES` and user-management Zod schemas in `packages/contracts/src/users.ts`.
    - Add `LAUNCHPAD_SINGLE_OPERATOR` and `LAUNCHPAD_SELF_SERVICE_ORGS` parsers in `packages/services/src/controller-config.ts`.
    - Add `canInstance` matrix in `packages/services/src/authorization.ts` and widen `Principal.instanceRole` to `"user" | "support" | "operator"`.
    - Update `authenticateApiKey` in `packages/services/src/api-keys.ts` to reject disabled creators.
    - Update `createOrganization` in `packages/services/src/organizations.ts` for `selfServiceOrgs`.
    - Implement `packages/services/src/users.ts` (`listUsersPage`, `changeUserRole`, `disableUser`, `enableUser`, `deleteUser`, `revokeUserSessionsAndKeys`) with unit & PostgreSQL tests covering all invariants and concurrency.
4. **Controller API, Session Guard & OpenAPI (`apps/controller/src/server`):**
    - Update `startup-settings.ts`, `session.ts` (`emailVerified`, `role: InstanceRole`, `disabled_at` check), `data.ts` (`getFeaturesFn`, `listUsersFn`), and `api.ts` (session `disabled_at` guard, `support` read-only access on `/status` and `/settings`, `selfServiceOrgs` wiring, and all 8 `/api/v1/users*` endpoints).
    - Document endpoints and schemas in `apps/controller/src/server/openapi.ts` and update `apps/controller/src/__tests__/hop.spec.ts`.
    - Add API tests in `apps/controller/src/server/api.spec.ts`.
5. **Controller UI (`/operator/users`, `/operator`, `/`, `/verify-email`):**
    - Create `apps/controller/src/routes/operator.users.tsx` and `apps/controller/src/routes/verify-email.tsx`.
    - Update `apps/controller/src/routes/operator.tsx` (read-only `support` support + Users nav item) and `apps/controller/src/routes/index.tsx` (Users nav item, self-service org creation form, unverified email banner with resend).
    - Regenerate `routeTree.gen.ts` via build/check.
6. **Verification, Self-Review & High-Risk Independent Review:**
    - Run `omni run check test build` and PostgreSQL integration tests.
    - Run `swe-self-review` and mandatory High-risk independent review (`swe-review`) before handing back.

---

## Rollback / Undo

- Code changes can be reverted cleanly on `feat/operator-user-management`.
- Once migration `20261224_008_saas_users_and_roles` has been applied to PostgreSQL, older application builds reject the database with `503 schema-mismatch` (`packages/database/src/migrate.ts`). Rolling back to an earlier release therefore requires the matched-backup restore procedure in `docs/upgrade.md`: stop the controller/workers, restore the pre-upgrade database backup matching the previous build, and redeploy the previous build.
- Hard-deleted users (only permitted when they have zero provenance records) cannot be restored without a database backup; operators are warned in the UI and guided toward Disable for accounts with history.
