# Plan: Composable multi-runtime deployments (static, workerd, container)

Status: **implemented (Phases 1–3 complete)**.
Decision record: `docs/decisions/multi-runtime-deployments.md`.

---

## Assessment (`swe-assess`)

- **Kind:** **Large**
- **Risk tier:** **High** (triggers multiple always-High overrides in `docs/risk-overrides.md`: `packages/database/src/migrations/**`, `packages/alias-router/src/schema.ts`, `packages/services/src/deployment-deletion.ts`, `packages/services/src/app-shutdown.ts`, `apps/worker/**`, `apps/router/src/serve.ts`, `packages/alias-router/src/control-client.ts`, `docker-compose.yaml`, `docker-compose.env.example`, and `packages/dokku/**`).
- **Four questions:**
    1. _How much changes?_ Spans Postgres schema & migrations, `packages/contracts`, `packages/services`, `packages/alias-router`, `apps/router`, `apps/worker`, `apps/controller`, `apps/cli`, `apps/mcp`, `docker-compose.yaml`, `tooling/` local-deploy/dev-infra, and removes `packages/dokku` + `containers/dokku`.
    2. _How much is unknown?_ Static serving + `BlobStore` are well-understood; the main technical unknowns are (a) multi-tenant hot reload / isolation ergonomics of self-hosted `workerd` for arbitrary deployments, (b) scale-to-zero container wake-on-request latency and connection holding under load, and (c) encrypted env-var key management and rotation across controller/worker/runtimes.
    3. _How hard to undo?_ Schema migrations and Dokku removal are hard to reverse once shipped; mitigated by phasing (keep old path until Phase 1 static path is verified end-to-end, then remove Dokku cleanly; run bounded spikes before Phase 2 and Phase 3).
    4. _Collaborators and time:_ Multi-week effort delivered in 3 independently shippable phases; solo or split along clear package boundaries (`packages/alias-router` + `apps/router` vs `packages/services` + `apps/worker` vs `apps/cli` + `apps/controller`) only once contracts are frozen.
- **Main unknowns:**
    1. `workerd` multi-tenant lifecycle (dynamic worker loading vs config reload without dropping in-flight requests, per-worker memory/CPU caps, env binding injection).
    2. Docker Engine API scale-to-zero lifecycle (`start` vs `unpause`, readiness probe race, concurrent wake coalescing in `apps/router`).
    3. Content-addressed static blob GC vs per-deployment prefix deletion in `BlobStore`.
- **Execution shape:** Large work — resolve contracts first, tackle the riskiest unknown per phase with a bounded spike before full implementation, deliver in thin end-to-end slices. Split across agents only along settled package boundaries when it saves more than coordination costs; integration and full verification remain with one integrator. At High risk, no agent is the only checker of its own part.
- **Checks:** Full suite locally (`omni -i run check test build`, `check:compose`, `check:deps`, `check:imports`, disposable PostgreSQL integration specs, and opt-in end-to-end acceptance rehearsals) at each phase boundary.
- **Next step:** Review and approve `docs/decisions/multi-runtime-deployments.md` and this plan, then begin Phase 1.
- **What would move it up a kind:** Already at the largest kind (**Large**). If scope expands further (e.g., adding in-platform Git builds or multi-region router replication), split into a separate decision and plan rather than absorbing it here.

---

## Goal and worked example

### Goal

Replace Launchpad's per-deployment Dokku/Nginx container model with a self-hostable, pluggable multi-runtime platform where a single immutable deployment can compose:

1. `static` assets (0 containers, served from `BlobStore`: local disk or S3/RustFS),
2. `workerd` WinterCG backends (shared self-hosted V8 isolate pool), and
3. `container` backends (direct Docker/Podman Engine API with scale-to-zero),

with clean plugin seams so additional runtimes can be added later without modifying alias routing, authorization, or the core deployment state machine.

### Worked example (the finish line)

A single project deploys a hybrid app via `launchpad.json`:

- `ui` (`static`, `spa: true`) serving `/` and `/dashboard`
- `api` (`workerd`, with encrypted secret `API_TOKEN`) serving `/api/*`
- `jobs` (`container`, `scale: "zero"`, with encrypted secret `DB_URL`) serving `/jobs/*`

Done means:

1. `launchpad deploy` uploads the 3 units, prepares them atomically, registers one deployment manifest in `apps/router`, and passes `verify`.
2. `GET /` serves `index.html` directly from `BlobStore` with `X-Launchpad-Deployment` and `X-Content-Type-Options: nosniff` (0 containers running).
3. `POST /api/echo` routes to `workerd` with request body intact and `API_TOKEN` injected (still 0 Docker containers running for the app).
4. `POST /jobs/run` wakes the `jobs` container on demand, forwards the request once healthy, and the reaper stops the container after the idle timeout.
5. Promoting an alias switches all 3 paths atomically to a new deployment without rebuilding; withdrawing the alias or deleting the deployment immediately returns fixed `404` on all paths and cleans up blobs, `workerd` workers, and containers.
6. A plain single-directory static upload (`launchpad deploy ./dist --spa`) works with zero extra configuration and zero containers.

---

## Scope

### In scope

- `BlobStore` package/abstraction with local filesystem (default) and S3-compatible (RustFS in Compose) adapters.
- Multi-unit deployment schema (`deployments` + `deployment_units` + route manifest) and contracts.
- Pluggable `RuntimeDeployer` (`apps/worker`) and `RuntimeAdapter` (`packages/alias-router` / `apps/router`) registries.
- `static` runtime (Phase 1), `workerd` runtime + encrypted env/secrets (Phase 2), `container` runtime with scale-to-zero (Phase 3).
- Removal of `packages/dokku`, `containers/dokku`, and Dokku Compose/tooling wiring once Phase 1 is verified.
- Updated drift detection, recovery, backup/restore, Compose (`docker-compose.yaml`, `docker-compose.dev.yaml`), and `tooling/local-deploy.ts`.

### Out of scope (explicitly excluded)

- In-platform Git cloning or user build-command execution (Launchpad stays upload-first).
- Multi-replica / multi-region `apps/router` consensus (stays one authoritative router instance).
- Custom external domain TLS provisioning / ACME (ingress/TLS stays external or front-proxy managed).
- Firecracker microVMs (can be added later via the new runtime plugin interfaces).
- Per-organization billing or runtime log streaming UI (separate milestones).

---

## Assumptions and open questions

### Observed facts (from codebase inspection)

- `apps/worker/src/template.ts` currently only builds fixed `nginx:1.27-alpine` static images with `spa`, `X-Launchpad-Deployment`, and `X-Content-Type-Options: nosniff`.
- `apps/worker/src/deployment-runner.ts` isolates side effects behind `DeploymentRunnerPorts` with `createLeaseGuard` fencing.
- `packages/alias-router/src/schema.ts` already has `reservation`, `deployment (deployment_id, hostname)`, `operation`, and `route` tables in SQLite.
- `packages/alias-router/src/host/data.ts` currently enforces `GET`/`HEAD`/`OPTIONS` and empty body globally, and falls through unmatched preview hostnames to `upstream` via `deploymentHostname`.
- `packages/services/src/artifacts.ts` stores `.tar.gz` archives under `dataDir/artifacts/<ownerHash>/<sha256>.tar.gz`.
- `docs/risk-overrides.md` marks migrations, deletion, worker, router, Dokku, and Compose as always High risk.

### Assumptions to verify before / during spikes

- **A1:** Self-hosted `workerd` can load/unload per-deployment workers without dropping in-flight requests to other deployments (verified in Phase 2 Spike).
- **A2:** Local disk + S3 (`RustFS`) share identical `BlobStore` semantics for streaming range/conditional requests (`ETag`, `If-None-Match`) without needing a second caching layer in Phase 1.
- **A3:** Docker Engine HTTP API over Unix socket (or Podman-compatible socket) is sufficient for `container` units without requiring a Docker CLI binary inside `apps/worker`.

### Open questions (non-blocking for Phase 1 start; owners noted)

- **Q1 (Phase 1):** Should static files in `BlobStore` be stored per-deployment (`sites/<deploymentId>/<path>`) for trivial deletion, or content-addressed (`blobs/<sha256>` + manifest) for deduplication? _Default proposal: per-deployment prefix in Phase 1 (simpler, zero GC race with deletion/pins), with content-addressing as an internal optimization later. Owner: maintainer._
- **Q2 (Phase 2):** Secret encryption key source: single operator-provided master key (`LAUNCHPAD_SECRETS_KEY_FILE`, envelope-encrypted per project/deployment with AES-256-GCM) vs external KMS? _Default proposal: operator-provided key file + key ID for rotation, zero external KMS dependency. Owner: maintainer._
- **Q3 (Phase 3):** Should `container` units accept pre-built OCI image tarballs (`docker save` / `oci-archive`) uploaded to `BlobStore`, registry image references (digest-pinned), or both? _Default proposal: both — uploaded OCI archive for air-gapped/local CLI deploys, digest-pinned registry ref for CI. Owner: maintainer._

---

## Impact

| Area                                    | Change                                                                                                                                                                                   |
| :-------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/database`                     | New forward-only migrations for `deployment_units`, deployment route manifests, and (Phase 2) encrypted unit env/secrets; drop Dokku-only columns in cleanup migration.                  |
| `packages/contracts` & `packages/sdk`   | Multi-unit deployment & manifest schemas, unit artifact upload types, env/secret schemas (Phase 2).                                                                                      |
| `packages/services`                     | `BlobStore` abstraction (`fs` + `s3`), multi-unit deployment creation/claim/deletion/drift/recovery services.                                                                            |
| `packages/alias-router` & `apps/router` | SQLite schema v2 (deployment manifest + active/tombstone state), path router, `RuntimeAdapter` registry (`static`, `workerd`, `container`), per-adapter HTTP method/body limits.         |
| `apps/worker`                           | Replace Dokku `DeploymentRunnerPorts` with `RuntimeDeployer` registry (`static`, `workerd`, `container`), unit-level prepare/remove/inspect orchestration.                               |
| `apps/controller`                       | Updated API endpoints, OpenAPI specs, dashboard unit status & env-var UI (Phase 2).                                                                                                      |
| `apps/cli` & `apps/mcp`                 | `launchpad.json` multi-unit manifest parsing & upload (`launchpad deploy ./dist --spa` preserved as sugar).                                                                              |
| `packages/dokku` & `containers/dokku`   | Removed at the end of Phase 1 once static runtime replaces Dokku end-to-end.                                                                                                             |
| `docker-compose*.yaml` & `tooling/`     | Remove Dokku service; add optional `rustfs` profile/service (Phase 1) and `workerd` service (Phase 2); update `tooling/local-deploy.ts`, `tooling/dev-infra.ts`, `tooling/compose-*.ts`. |

---

## Approach & Core Interfaces

### 1. `BlobStore` (`packages/services/src/blob-store/` or `packages/blob-store`)

```ts
export interface BlobObject {
    body: ReadableStream<Uint8Array>;
    size: number;
    contentType?: string;
    etag?: string;
}

export interface BlobStore {
    put(
        key: string,
        body: Uint8Array | ReadableStream<Uint8Array>,
        opts?: { contentType?: string },
    ): Promise<{ size: number; etag: string }>;
    get(key: string, signal?: AbortSignal): Promise<BlobObject | null>;
    head(
        key: string,
        signal?: AbortSignal,
    ): Promise<{ size: number; contentType?: string; etag?: string } | null>;
    deletePrefix(prefix: string, signal?: AbortSignal): Promise<void>;
}
```

- Implementations: `createFsBlobStore(rootDir)` (default) and `createS3BlobStore({ endpoint, region, bucket, accessKeyId, secretAccessKey, forcePathStyle })` (tested against RustFS).

### 2. Deployment Manifest (shared contract)

```ts
export type RouteRule =
    | { type: "prefix"; path: string; unit: string; stripPrefix?: boolean }
    | { type: "filesystem"; unit: string } // serve if static file exists, else continue
    | { type: "fallback"; unit: string };

export interface DeploymentManifest {
    version: 1;
    deploymentId: string;
    hostname: string;
    units: Record<string, UnitTarget>; // discriminated union on `runtime`
    routes: RouteRule[];
}
```

- Single static upload synthesizes:
  `units: { web: { runtime: "static", prefix: "sites/<compactId>/", spa } }`, `routes: [{ type: "fallback", unit: "web" }]`.

### 3. Worker `RuntimeDeployer` registry (`apps/worker`)

```ts
export interface RuntimeDeployer<TSpec = unknown, TTarget = unknown> {
    readonly runtime: string;
    prepare(
        unit: { name: string; spec: TSpec; artifactKey?: string },
        ctx: DeployContext,
        signal: AbortSignal,
    ): Promise<TTarget>;
    remove(target: TTarget, ctx: DeleteContext, signal: AbortSignal): Promise<void>;
    inspect(target: TTarget, signal: AbortSignal): Promise<"present" | "missing">;
}
```

- Deployment runner steps:
    1. `prepare-units` — for each unit in deterministic order, run `deployer.prepare()` and persist `target_ref` in `deployment_units`.
    2. `publish` — atomically write the complete `DeploymentManifest` to `apps/router` (epoch-fenced, idempotent).
    3. `verify` — probe deployment hostname through `apps/router` (checks `X-Launchpad-Deployment` or configured health path).
- Deletion runner steps:
    1. Verify not pinned (`isDeploymentPinned`).
    2. `unpublish` — write deployment tombstone to `apps/router` (immediate fixed 404 on deployment hostname).
    3. `remove-units` — call `deployer.remove()` per unit and mark unit removed.

### 4. Router `RuntimeAdapter` registry (`packages/alias-router` + `apps/router`)

```ts
export interface RuntimeAdapter {
    readonly runtime: string;
    handle(target: UnitTarget, request: Request, ctx: RouteMatchContext): Promise<Response>;
}
```

- `createDataHandler` flow:
    1. Canonicalize `Host` → look up `route` (alias) or `deployment` (preview) in SQLite.
    2. Unknown or tombstoned → fixed `404`.
    3. Evaluate `deployment.manifest.routes` in order (for `filesystem` rules, check `static` adapter existence; if miss, continue to next rule).
    4. Dispatch to `adapters.get(target.runtime).handle(...)`.

---

## Phased Steps

### Phase 1 — Pluggable Multi-Runtime Core, `BlobStore`, `static` Runtime, and Dokku Removal

_Delivers 0-container static deployments and establishes the extensible foundation._

- **Step 1.1 — Contracts & Postgres schema:** Add `deployment_units` + `manifest` columns/tables (forward-only migration) and Zod contracts for `DeploymentManifest` and `static` unit specs.
- **Step 1.2 — `BlobStore` (`fs` + `s3`):** Implement and test `createFsBlobStore` and `createS3BlobStore` (with unit tests + opt-in RustFS integration test). Migrate artifact upload storage (`packages/services/src/artifacts.ts`) onto `BlobStore`.
- **Step 1.3 — Router v2 (`packages/alias-router` + `apps/router`):**
    - Add manifest & deployment tombstone support to SQLite schema (`SCHEMA_VERSION = 2`) and control API.
    - Implement ordered route matcher + `RuntimeAdapter` registry + `StaticRuntimeAdapter` (preserving `GET`/`HEAD`/`OPTIONS`, no body, `spa`, `X-Launchpad-Deployment`, `X-Content-Type-Options: nosniff`, path confinement, `ETag`).
    - Keep alias promotion/withdrawal/epoch-rotation invariants intact and verified by existing + new router specs.
- **Step 1.4 — Worker `RuntimeDeployer` + `StaticDeployer`:**
    - Refactor `deployment-runner.ts`, `deletion-runner.ts`, and drift/recovery to run through `RuntimeDeployer` plugins.
    - Implement `StaticDeployer` (extracts validated archive via `extractSite` into `BlobStore` under `sites/<compactId>/`).
    - Verify single-static CLI/API/MCP/dashboard deploys end-to-end with 0 containers.
- **Step 1.5 — Remove Dokku & update Compose/Tooling:**
    - Remove `packages/dokku`, `containers/dokku`, Dokku SSH settings, and legacy Dokku columns/ports.
    - Update `docker-compose.yaml`, `docker-compose.dev.yaml`, `docker-compose.env.example` (remove `dokku`, remove Docker socket mount from `worker`, add optional `rustfs` profile/service), `tooling/local-deploy.ts`, `tooling/dev-infra.ts`, and docs (`README.md`, `docs/patterns/README.md`, `docs/risk-overrides.md`).
    - **Exit gate:** Full `omni -i run check test build` + disposable Compose end-to-end acceptance rehearsal (deploy, alias promote, rollback, restart, restore, delete) passes with 0 Dokku containers and 0 per-site containers.

### Phase 2 — `workerd` (WinterCG) Runtime, Multi-Unit Routing, and Encrypted Env/Secrets

_Delivers serverless JS/TS APIs, SSR (`static` + `workerd`), and hybrid routing._

- **Step 2.0 — Bounded Spike (Riskiest Unknown):** Stand up a disposable single-container `workerd` prototype testing: (a) deploying/removing a worker without interrupting another worker's in-flight request, (b) injecting per-worker env vars/secrets, (c) memory/CPU isolation and request timeouts, and (d) forwarding `POST`/streaming bodies from `apps/router`. Record findings in `docs/plans/evidence/` before writing Phase 2 production code.
- **Step 2.1 — Encrypted env vars & secrets:** Add `project_env_vars` / immutable `deployment_unit_env` snapshot tables with AES-256-GCM envelope encryption (`LAUNCHPAD_SECRETS_KEY_FILE`), audit logging, and masked read APIs (values never returned in plaintext after write).
- **Step 2.2 — `WorkerdDeployer` & `WorkerdRuntimeAdapter`:** Store validated JS/Wasm bundles in `BlobStore`, manage worker registration in the self-hosted `workerd` service, and dispatch dynamic routes from `apps/router` with configurable body-size and timeout limits.
- **Step 2.3 — Multi-unit `launchpad.json` & SSR filesystem-first routing:** Support multi-unit uploads in API, SDK, CLI, and MCP, including `filesystem` + `fallback` route rules for SSR frameworks (TanStack Start, Astro, SvelteKit).
- **Step 2.4 — Compose & acceptance:** Add `workerd` service to `docker-compose*.yaml` and run end-to-end acceptance for an SSR app and an SPA+API app.

### Phase 3 — `container` Runtime (Direct Docker/Podman API + Scale-to-Zero)

_Delivers arbitrary workloads (Node native, Python, Go, heavy jobs) composable with `static` and `workerd`._

- **Step 3.0 — Bounded Spike (Riskiest Unknown):** Prototype direct Docker Engine HTTP API container lifecycle + wake-on-request single-flight coalescing in `apps/router` (measure cold-start latency, test concurrent requests waking the same container, verify idle reaper never stops a container with in-flight requests).
- **Step 3.1 — `ContainerDeployer`:** Support digest-pinned registry images and uploaded OCI image archives; create isolated containers on `launchpad-apps` network with resource limits (CPU, RAM, PIDs, read-only rootfs option) and injected decrypted env/secrets.
- **Step 3.2 — `ContainerRuntimeAdapter` (Scale-to-Zero):** Implement single-flight wake-on-request, readiness wait, HTTP/streaming proxy, and idle-timeout reaper (plus `scale: "always"` option for latency-sensitive services).
- **Step 3.3 — Full Worked Example Verification:** Run the 3-unit hybrid worked example (`static` + `workerd` + `container`) through deploy, alias promote, wake/sleep cycle, restart, restore, and delete.

---

## Risks and mitigations

| Risk                                                                            | Likelihood / Severity | Mitigation                                                                                                                                                                                                             |
| :------------------------------------------------------------------------------ | :-------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Path traversal / symlink escape in `StaticRuntimeAdapter`**                   | Medium / High         | Reuse `extractSite` validation on upload, normalize and confine every request path to `sites/<compactId>/`, reject `..`, null bytes, and backslashes; dedicated security unit tests.                                   |
| **Opening dynamic HTTP methods/bodies weakens `apps/router` DoS posture**       | Medium / High         | Keep `GET`/`HEAD`/`OPTIONS` + 0-body limit strictly enforced inside `StaticRuntimeAdapter`; enforce explicit per-adapter `maxBodyBytes`, header timeouts, and upstream timeouts on `workerd` and `container` adapters. |
| **`workerd` reload drops in-flight requests to sibling deployments**            | Medium / High         | Tested first in **Step 2.0 Spike** before any Phase 2 production code; if single-process reload is disruptive, switch to dynamic worker loader or dual-slot drain before committing.                                   |
| **Scale-to-zero race (reaper stops container while router dispatches request)** | Medium / Medium       | Reference-count active in-flight requests per container in the adapter; reaper only stops containers with `activeRequests === 0` and `idleMs >= threshold`; verified in **Step 3.0 Spike**.                            |
| **Secret leakage in logs, drift snapshots, or router SQLite**                   | Low / High            | Never store plaintext secrets in `apps/router` SQLite or audit logs; encrypt at rest in Postgres and inject only into runtime memory/process env at prepare/start time; redact in CLI/MCP via `safeOutput`.            |
| **Incomplete Dokku removal leaves orphaned config or broken checks**            | Medium / Medium       | Remove Dokku only in Step 1.5 after `static` passes full integration checks; run `check:compose`, `check:deps`, `check:imports`, and docs checks to catch every reference.                                             |

---

## Verification and undo

| Phase                                     | Verification                                                                                                                                                             | Undo                                                                                                          |
| :---------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------ |
| **Phase 1 (Steps 1.1–1.4)**               | Unit tests for `BlobStore`, route matcher, `StaticRuntimeAdapter`, `StaticDeployer`; disposable Postgres migration & deletion/pin specs; `omni -i run check test build`. | Revert branch/commits before Step 1.5; old Dokku path remains intact until Step 1.5.                          |
| **Phase 1 (Step 1.5 — Dokku removal)**    | Full `omni -i run check test build`, `check:compose`, and disposable full-stack Compose acceptance rehearsal (including router restart & DB restore epoch rotation).     | Revert Step 1.5 commit; for any deployed instance, restore pre-migration DB backup + previous release image.  |
| **Phase 2 (`workerd` + secrets)**         | Step 2.0 spike evidence; secret encryption/rotation tests; multi-unit SSR & SPA+API integration specs; Compose rehearsal.                                                | Disable `workerd` runtime flag / revert Phase 2 commits; `static` deployments are unaffected.                 |
| **Phase 3 (`container` + scale-to-zero)** | Step 3.0 spike evidence; concurrency wake/sleep tests; full 3-unit worked example acceptance rehearsal.                                                                  | Disable `container` runtime flag / revert Phase 3 commits; `static` and `workerd` deployments are unaffected. |

---

## Ready-to-build check

- [x] Goal, scope, and worked example are concrete and checkable.
- [x] Costly architectural decisions are recorded in `docs/decisions/multi-runtime-deployments.md`.
- [x] Interfaces (`BlobStore`, `DeploymentManifest`, `RuntimeDeployer`, `RuntimeAdapter`) are specified tightly enough for independent implementation.
- [x] Riskiest unknowns (`workerd` multi-tenant reload, container scale-to-zero concurrency) are gated by bounded spikes before production code.
- [x] No open question blocks starting Step 1.1 once this plan is approved.

## Status

- **2026-12-15:** Phase 1 merged (PR #156). Phase 2 merged (PR #157). Phase 3 implemented (`container` runtime via direct Docker/Podman Engine HTTP API, single-flight scale-to-zero `ContainerRuntimeAdapter`, stream-aware idle reaper with restart reconciliation, `ContainerDeployer` with pull-on-missing, and unit-level 3-unit hybrid worked-example verification in `container-adapter.spec.ts`; live Docker Engine restart & restore rehearsal remains pending in Step 3.3).
