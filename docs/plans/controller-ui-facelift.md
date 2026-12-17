# Plan: Controller UI Facelift (Solid 2 + TanStack Router + Pureform)

Status: **implemented (Steps 1–6 complete; `omni run check test build` 110/110 passing; `test:integration` requires live PostgreSQL)**.

---

## Assessment (`swe-assess`)

- **Kind:** **Large**
- **Risk tier:** **High** — touches `Always High risk` scopes in `docs/risk-overrides.md`:
    - `apps/controller/src/server/auth-session.ts`
    - `apps/controller/src/server/session.ts`
    - `apps/controller/src/lib/auth-client.ts`
    - `apps/controller/src/server/startup-settings.ts` (Nitro server plugin wiring)
    - Plus SSR permission-gating and one-time API key reveal invariants verified by `apps/controller/src/__tests__/hop.spec.ts`.
- **Four questions:**
    1. _How much changes?_ All UI routes, components, styling, client libs, and Vite/server-entry wiring inside `apps/controller` (replacing React + TanStack React Start + Nitro + Skeleton + Tailwind with Solid 2 Start mode via `@solidjs/vite-plugin@3.0.1`, `@tanstack/solid-router@2.0.0-rc.12`, and Pureform). Elysia API (`apps/controller/src/server/api.ts`), services (`packages/services`), database (`packages/database`), contracts (`packages/contracts`), worker, router, CLI, and MCP are untouched.
    2. _How much is unknown?_ Integrating `@pureform/bundler/vite` (`target: "css"`) with Solid 2 Start mode (`solid({ start: { middleware, serverRenderSetup }, ssr: true })`) + `@tanstack/solid-router@2.0.0-rc.12` + a thin Bun server wrapper emitting `.output/server/index.mjs` (preserving `hop.spec.ts` and Docker/Compose startup), plus `@pureform/solid@0.1.0-rc.2` peer-dep resolution against `solid-js@2.0.5`.
    3. _How hard to undo?_ Reversible cleanly per step / branch before merge; no database migrations or API contract changes.
    4. _Collaborators and time:_ Single developer/agent, delivered in 6 ordered, independently verifiable thin slices.
- **Main unknowns:**
    1. `@pureform/bundler/vite` CSS emission and `virtual:pureform/registry` behavior during Solid 2 Start mode SSR + client hydration in `vite build`.
    2. Exact Solid 2 Start mode server-function URL path & request-event cookie/IP access (`getRequestEvent` / `middleware.ts`) for `auth-session.ts`, body-framing limits, and Elysia `/api/**` dispatch.
- **Chosen next step:** Run Step 1 (minimal Solid 2 Start mode + `@tanstack/solid-router@2.0.0-rc.12` + Pureform + Bun server + Elysia spike) to retire both unknowns before porting full screens.
- **What would move it up / change the plan:** Any discovered need to alter HTTP API routes, schemas, or authorization rules in `packages/services` (would require a separate decision and API plan).

---

## Goal and Worked Example

### Goal

Replace the `apps/controller` React/Skeleton UI with a responsive, Material 3 Pureform UI built on **Solid 2 Start mode** (`solid-js@2.0.5`, `@solidjs/web@2.0.5`, `@solidjs/vite-plugin@3.0.1` with `start: { middleware, serverRenderSetup }, ssr: true`, following `solidjs/templates/solid-v2/fullstack-tanstack`) and **TanStack Solid Router** (`@tanstack/solid-router@2.0.0-rc.12`, `@tanstack/router-plugin`), surfacing **every control observable through the controller HTTP API** with strict permission, role-assignment, fresh-session, and feature-flag gating, and dynamically adapting its layout across compact, medium, expanded, and large viewports.

### Worked Example (The Finish Line)

1. **Happy path (Operator -> Owner -> Deployer -> Viewer):**
    - Operator signs in at `/login`, sees **Instance Status** (`/operator`, backed by `GET /api/v1/status`: DB status, stored artifacts, worker heartbeats, leases, warnings) and **Create organization** on `/`.
    - Operator creates org `Acme` with `owner@example.com` as owner. Operator is **not** a member of `Acme` and gets `404 Organization not found` at `/orgs/<acmeId>`.
    - Owner signs in, navigates to `/orgs/<acmeId>`, creates project `Web`, adds `deployer@example.com` (`deployer`) and `viewer@example.com` (`viewer`), issues an API key (shown once, copied via `CopyButton`, cleared on dismiss or `pagehide`), creates app `site`, uploads a `.tar.gz` via `FileUpload`, deploys with `ttl` / `spa` (or multi-unit config), inspects live **Deployment Events** (`GET .../events`), creates alias `prod`, promotes the deployment, and rolls back to a prior retained deployment.
    - Viewer opens `/orgs/<acmeId>`: sees org summary, projects, apps, deployments, deployment events, aliases, alias operations, and member list — and **never** sees mutation forms, delete/shutdown buttons, invitations, or API key metadata/controls.
2. **Complexities:**
    - Viewport resize dynamically switches navigation (`NavigationBar` `<600px` -> collapsed `NavigationRail` `600–839px` -> expanded `NavigationRail` `>=840px`) and detail inspection (`BottomSheet` -> modal `SideSheet` -> docked `Splitter`/`SideSheet` pane) without losing selection or active form state.
    - Admin in `Members` can assign/remove only `viewer` and `deployer` (`canAssignRole`), never `admin` or `owner`. Sole `owner` cannot leave.
    - Fresh-session gate (`<= 15m`) disables API key issuance **and** reconciliation requests when stale, offering one-click sign-out-and-return-to-page.
    - Sensitive API key reveal never enters SSR HTML or loader payloads, locks sibling controls while active, wipes synchronously on `pagehide`/`pageshow`, and enters uncertain-attempt recovery on ambiguous responses.
3. **Edge cases & failure paths:**
    - Unauthenticated request to `/`, `/operator`, or `/orgs/$orgId` returns `302`/`307` redirect to `/login`.
    - Database/schema 503 renders shared `ErrorPage` with retry and no raw SQL error text.
    - SMTP disabled hides `Forgot your password?`, redirects `/forgot-password` -> `/login`, and hides invitations UI.
    - All security headers (`x-frame-options: DENY`, `x-content-type-options: nosniff`, `content-security-policy: frame-ancestors 'none'`, `referrer-policy: no-referrer`, `cache-control: no-store` on `/api/**`, `/`, `/orgs/**`, `/operator`, `/_serverFn/**`) and `/_serverFn/**` body-framing limits remain intact.

---

## Scope

### In Scope

- Migrate `apps/controller` UI from React 19 + TanStack React Start + Nitro + Skeleton 5 + Tailwind 4 to:
    - `solid-js@2.0.5`, `@solidjs/web@2.0.5`, `@solidjs/vite-plugin@3.0.1` (Start mode: `start: { middleware, serverRenderSetup }, ssr: true`, with `"use server"` server functions)
    - `@tanstack/solid-router@2.0.0-rc.12`, `@tanstack/router-plugin` (no `@tanstack/solid-start` needed)
    - `@pureform/core`, `@pureform/css-adapter`, `@pureform/material`, `@pureform/preset`, `@pureform/solid`, `@pureform/styling`, `@pureform/styling-web`, `@pureform/theme`, `@pureform/bundler` (`0.1.0-rc.2`, CSS target matching `~/Repositories/pureform-mdx/apps/demo`)
    - Thin Bun server wrapper emitting `.output/server/index.mjs` around Solid 2 Start mode's `handleRequest(request)` (serving client assets + `/_scalar` and running `startup-settings.ts` so `Dockerfile`, Compose, and `hop.spec.ts` keep working unchanged)
- Adaptive Material 3 layout across 4 window size classes (Compact `<600px`, Medium `600–839px`, Expanded `840–1199px`, Large `>=1200px`).
- Full coverage of all browser-accessible endpoints in `apps/controller/src/server/api.ts`, including newly exposed UI controls:
    - Operator Instance Status dashboard (`GET /api/v1/status`)
    - Deployment Events timeline with `after`/`limit` paging (`GET .../deployments/:deploymentId/events`)
    - Single Deployment & Alias inspectors (`GET .../deployments/:deploymentId`, `GET .../aliases/:aliasId`)
    - Deployment `ttl` and multi-unit (`static` / `workerd` / `container`) configuration inputs
    - Pagination (`limit` / `cursor` / `Link: rel="next"`) across list views
    - Role-accurate `canAssignRole` & sole-owner gating in Members/Invitations
    - Fresh-session (`<= 15m`) gating on reconciliation requests as well as API keys
- Update `docs/patterns/README.md` and `docs/tooling.md` in the same change once migration completes.

### Out of Scope (Explicitly Excluded)

- Changes to `apps/controller/src/server/api.ts`, `packages/services/**`, `packages/database/**`, `packages/contracts/**`, `apps/worker`, `apps/router`, `apps/cli`, `apps/mcp`.
- Endpoints not mounted in `api.ts` (organization deletion, project deletion, env-var CRUD) and bearer-key-only `GET /api/v1/key`.
- Switching from Nitro Bun preset or altering Docker/Compose deployment topology.

---

## Architecture & Responsive Layout

### Package Stack Decision

- **Chosen:** Solid 2 Start mode (`solid-js@2.0.5`, `@solidjs/web@2.0.5`, `@solidjs/vite-plugin@3.0.1` with `start: { middleware, serverRenderSetup }, ssr: true`) + `@tanstack/solid-router@2.0.0-rc.12` + `@pureform/solid@0.1.0-rc.2` (CSS target via `@pureform/bundler/vite`).
- **Rejected:**
    - `@solidjs/start@2.2.5`: targets Solid 1 (`solid-js@^1.9.15`) and was retired in favor of Solid 2 Start mode; incompatible with `@pureform/solid`.
    - `@tanstack/solid-start`: unnecessary when Solid 2 Start mode already provides streaming SSR, middleware, `serverRenderSetup`, and `"use server"` server functions natively.
    - `@tanstack/solid-router@1.170.44` (latest non-RC): targets Solid 1 only; incompatible with Solid 2 and Pureform.

### Responsive Shell & Breakpoints

| Class        | Viewport     | Navigation                            | Content Layout                           | Inspector / Forms                    |
| ------------ | ------------ | ------------------------------------- | ---------------------------------------- | ------------------------------------ |
| **Compact**  | `< 600px`    | Bottom `NavigationBar` + top `AppBar` | Single column (`Card` / `List`)          | `BottomSheet` / full-screen `Dialog` |
| **Medium**   | `600–839px`  | Collapsed `NavigationRail`            | Single column (`Table` / `Card`)         | Modal `SideSheet`                    |
| **Expanded** | `840–1199px` | Expandable `NavigationRail`           | 2-pane master–detail (`Splitter` / grid) | Docked `SideSheet`                   |
| **Large**    | `>= 1200px`  | Persistent expanded `NavigationRail`  | 2- or 3-pane workspace + KPI grid        | Docked inspector pane                |

### Route Tree & Permission Gates

| Route                   | Purpose                                                                      | Gate                                                                                                                                                                                                               |
| ----------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/login`                | Sign in + optional password-reset link                                       | Unauthenticated (redirects if signed in); reset link requires `features.emailRecovery`                                                                                                                             |
| `/forgot-password`      | Request password reset                                                       | Public; redirects to `/login` unless `features.emailRecovery`                                                                                                                                                      |
| `/reset-password`       | Complete password reset (`?token=`)                                          | Public with `token`                                                                                                                                                                                                |
| `/accept-invitation`    | Preview & accept invitation (`?token=`)                                      | Public token holder (session-aware)                                                                                                                                                                                |
| `/`                     | Organizations list + Create organization                                     | Signed-in session; Create organization requires `instanceRole === "operator"`                                                                                                                                      |
| `/operator`             | Instance status (`GET /api/v1/status`)                                       | Signed-in session + `instanceRole === "operator"` only                                                                                                                                                             |
| `/orgs/$orgId`          | Org overview (SSR-compatible summary + quick links)                          | Org member (`404` for non-members, including non-member operators)                                                                                                                                                 |
| `/orgs/$orgId/projects` | Projects list & creation                                                     | View: member; Create: `deployer+` (`project:create`)                                                                                                                                                               |
| `/orgs/$orgId/apps`     | Apps, Deployments (+ Events, TTL, Units), Aliases (+ Ops, Promote, Withdraw) | View: member (`app:read`); Deploy/Alias/Promote/Delete deployment: `deployer+`; Shutdown & Reconciliation: `admin+` (Reconciliation also requires fresh session `<= 15m`)                                          |
| `/orgs/$orgId/members`  | Members & Invitations                                                        | View members: member; Add/Remove others: `admin+` limited by `canAssignRole` (`admin` -> `viewer\|deployer`; `owner` -> all); Leave: self (blocked for sole owner); Invitations: `admin+` & `features.invitations` |
| `/orgs/$orgId/api-keys` | API key metadata, issuance & revocation                                      | `admin+` (`apikey:manage`) only; Issue requires fresh session `<= 15m`; secret never in SSR/loader                                                                                                                 |
| `/api/$`                | Elysia API mount (unchanged)                                                 | Enforces all backend auth/authz/origin/framing rules                                                                                                                                                               |

---

## Ordered Steps, Verification & Undo

1. **Step 1 — Spike: Solid 2 Start Mode + TanStack Solid Router + Pureform + Bun Server + Elysia**
    - _Work:_ Update `package.json` catalog and `apps/controller/package.json`, `vite.config.ts`, `tsconfig.json`, `src/styles.css`, `src/Document.tsx`, `src/App.tsx`, `src/router.tsx`, `src/setup.tsx`, `src/middleware.ts` (security headers, `/api/**` Elysia dispatch, server-function body-framing limit), thin Bun production entry emitting `.output/server/index.mjs`, `src/server/auth-session.ts`, `src/server/session.ts`, `src/server/data.ts`, and minimal `/login` + `/` routes. Verify Pureform CSS extraction + SSR hydration + Bun build + security headers + server-function framing.
    - _Verify:_ `omni -i run check:types build -p @launchpad-kit/controller` and API/auth/header tests in `apps/controller/src/__tests__/hop.spec.ts`.
    - _Undo:_ `git checkout` / revert Step 1 commit.
2. **Step 2 — Adaptive Pureform AppShell & Auth Flows**
    - _Work:_ Build `PureformProvider` root, light/dark scheme switcher, breakpoint detector, responsive `AppBar` + `NavigationRail`/`NavigationBar` shell, `ErrorPage`, and complete `/login`, `/forgot-password`, `/reset-password`, `/accept-invitation`.
    - _Verify:_ Unit tests + auth/SMTP/redirect tests in `hop.spec.ts`.
    - _Undo:_ Revert Step 2 commit.
3. **Step 3 — Home (`/`) & Operator Status Dashboard (`/operator`)**
    - _Work:_ Build paginated Organizations list, operator-only Create Organization form/dialog, and `/operator` Instance Status dashboard (`GET /api/v1/status`: DB readiness, artifact count/bytes, worker heartbeats table, lease counters, warnings, manual refresh).
    - _Verify:_ Unit tests for operator vs user gating + `hop.spec.ts` home & status assertions.
    - _Undo:_ Revert Step 3 commit.
4. **Step 4 — Organization Shell, Overview, Projects, Members & Invitations**
    - _Work:_ Build `/orgs/$orgId` layout with org switcher, role badge, Overview, Projects (paginated list + create), Members (enforcing `canAssignRole` + sole-owner leave guard), and Invitations (`features.invitations` gated).
    - _Verify:_ Unit tests for role-assignment/gating helpers + `hop.spec.ts` org/member/invitation assertions.
    - _Undo:_ Revert Step 4 commit.
5. **Step 5 — Apps, Deployments (Events, TTL, Multi-Unit) & Aliases**
    - _Work:_ Build responsive master–detail `/orgs/$orgId/apps` workspace: app selector/list + create app, `FileUpload` archive uploader, deployment form (`artifactId`, `spa`, `ttl`, optional `units` builder), deployments table + single-deployment inspector + incremental `GET .../events` timeline, aliases list + operations history + compare-and-swap promote/rollback/withdraw (with idempotency keys), app shutdown with `blockedBy` details, and fresh-session-gated reconciliation requests.
    - _Verify:_ Unit tests (`lib/deployment-apps.spec.ts`) + `apps/controller/src/__tests__/deployments-hop.spec.ts`.
    - _Undo:_ Revert Step 5 commit.
6. **Step 6 — API Keys (High-Risk) + Cleanup + Docs**
    - _Work:_ Port `ApiKeys` to Pureform (`CopyButton`, `Dialog`, `Checkbox`, `Select`, `Badge`) preserving all security invariants (no secret in SSR/loader, synchronous `pagehide`/`pageshow` wipe, uncertain-attempt recovery, 15-minute fresh-session countdown/re-auth), remove unused React/Skeleton/Tailwind dependencies, update `docs/patterns/README.md` and `docs/tooling.md`.
    - _Verify:_ Full `omni -i run check test build` and `omni -i run test:integration -p @launchpad-kit/controller` (`hop.spec.ts` + `deployments-hop.spec.ts`).
    - _Undo:_ Revert Step 6 commit.

---

## Risks & Mitigations

| Risk                                                                                                                        | Likelihood / Impact | Mitigation                                                                                                                                            |
| --------------------------------------------------------------------------------------------------------------------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@pureform/solid@0.1.0-rc.2` peerDep pin (`solid-js: 2.0.0-rc.15`) causes install or runtime mismatch with `solid-js@2.0.5` | Medium / High       | Tested first in Step 1 spike; check Bun resolution and runtime SSR/hydration before writing UI screens.                                               |
| `@pureform/bundler/vite` CSS generation conflicts with Solid 2 Start mode SSR bundling                                      | Medium / High       | Tested first in Step 1 spike; verify production `bun .output/server/index.mjs` serves styles cleanly.                                                 |
| Regression in SSR permission gating or API key secret leakage                                                               | Low / High          | Keep all authorization in `packages/services`; keep secrets out of loaders; run full `hop.spec.ts` SSR HTML assertions at every step.                 |
| Server-function endpoint path differs in Solid 2 Start mode vs `/_serverFn/**`                                              | Low / High          | Apply body-framing middleware to Solid 2's server-function path in `src/middleware.ts` and update `hop.spec.ts` server-function path check if needed. |
| Loss of fresh-session or idempotency-key guarantees during port                                                             | Low / Medium        | Reuse framework-free helpers in `apps/controller/src/lib/{api,api-keys,deployment-apps,problem,safe-next}.ts` and their existing unit specs.          |

---

## Resolved Decisions

1. **Theme:** Custom Material 3 brand seed color configured in `pureform.config.ts` (default `#2563EB` Launchpad cobalt, easily changed in one place) with light/dark scheme toggle.
2. **Sub-routes & tests:** Clean dedicated sub-routes (`/orgs/$orgId` lightweight overview, `/orgs/$orgId/projects`, `/orgs/$orgId/apps`, `/orgs/$orgId/members`, `/orgs/$orgId/api-keys`, `/operator`), updating `hop.spec.ts` to assert all SSR permission-gating and no-secret-leak invariants on the new sub-route URLs and adding unit tests for new UI gating/helpers.
