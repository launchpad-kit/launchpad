# Composable multi-runtime deployments and Dokku removal

Date: 2026-12-15.
Status: **proposed; awaiting review before implementation**.
Related plan: `docs/plans/multi-runtime-deployments.md`.
Related decision: `docs/decisions/deployment-alias-routing.md` (generation-checked alias routing invariants remain in force).

## Context and decision

Today, Launchpad wraps every static archive in a dedicated `nginx:1.27-alpine` Docker image (`apps/worker/src/template.ts`), streams `docker save` over SSH to Dokku (`apps/worker/src/ports.ts`, `packages/dokku`), and leaves one running Nginx container per deployment. Meanwhile, `apps/router` (`packages/alias-router`) already owns the single public data plane with durable, epoch-fenced, generation-checked SQLite routing state.

Running one container per static deployment is wasteful in RAM, CPU, build time, and operational complexity (including mounting the host Docker socket into both the worker and Dokku). At the same time, Launchpad needs to grow beyond static sites to support dynamic/SSR applications and hybrid workloads — while remaining 100% self-hostable.

### Decisions

1. **Composable multi-unit deployment model.**
   A deployment is an immutable snapshot containing **1..N named runtime units** and an **ordered route manifest** behind one deployment hostname. A single app may use one runtime or combine several (for example: static SPA at `/*`, WinterCG serverless API at `/api/*`, and an arbitrary container at `/jobs/*`; or filesystem-first static assets with SSR fallback).
    - Initial built-in runtimes:
        - `static` — served directly from `BlobStore` by `apps/router` (0 containers).
        - `workerd` — WinterCG / V8 isolate runtime for JS/TS serverless & SSR (one shared self-hosted `workerd` service).
        - `container` — arbitrary workloads via the Docker/Podman Engine API, supporting scale-to-zero (sleep-on-idle, wake-on-request) or always-on.
    - Extensibility: both `apps/worker` (`RuntimeDeployer`) and `apps/router` (`RuntimeAdapter`) dispatch through pluggable registries keyed by `runtime_kind`, so adding future runtimes requires no core control-plane or alias-routing redesign.

2. **Remove Dokku.**
   Drop `packages/dokku`, `containers/dokku`, and SSH-based Dokku deployment/drift commands. Dokku adds unnecessary indirection: `static` and `workerd` do not use it, and `container` units need path-level composition and scale-to-zero that Dokku does not provide. Static-only and `static`+`workerd` self-hosters no longer need a Docker socket mounted at runtime at all; `container` deployments talk directly to the Docker/Podman Engine API.

3. **Unify `apps/router` as the authoritative data plane for all deployments.**
   Extend `packages/alias-router`'s SQLite `deployment` table to store each deployment's immutable route manifest and active/tombstoned state. Remove blind regex preview fallthrough (`deploymentHostname` forwarding to Dokku). Aliases continue to point to `deployment_id` under the existing epoch-fenced, generation-checked contract (`docs/decisions/deployment-alias-routing.md`).

4. **Upload-first artifact model (no in-platform Git builds).**
   CLI and CI continue to build locally and upload pre-built artifacts (static archives, `workerd` bundles, or OCI image archives/references). This keeps the controller and worker fast, deterministic, and free of arbitrary user build-script execution.

5. **`BlobStore` abstraction: local disk default + S3-compatible (RustFS recommended).**
   Introduce a minimal `BlobStore` interface (`put`, `get`, `stream`, `head`, `delete`) used for static assets, uploaded archives, and `workerd` bundles.
    - Single-node default: local filesystem (0 extra containers).
    - Multi-node / object storage: standard S3 API (`GetObject`, `PutObject`, `HeadObject`, `DeleteObject`). Bundle **RustFS** (Apache-2.0) as the optional self-hosted S3 service in Compose; any S3-compatible store (SeaweedFS, Garage, Cloudflare R2, AWS S3) works without code changes.

6. **Per-unit environment variables and secrets for dynamic runtimes.**
   Support encrypted-at-rest per-project / per-unit environment variables and secrets (starting in Phase 2 with `workerd` and Phase 3 with `container`), snapshotted immutably per deployment so promotions and rollbacks remain deterministic.

7. **Breaking changes accepted where they produce a cleaner design.**
   Rather than carrying Dokku-specific columns (`dokku_app_name`, `image_tag`, `image_id`) and single-runtime assumptions forward, the deployment schema, router control payloads, and Compose stack will be redesigned cleanly around multi-unit manifests. Ergonomic CLI defaults (e.g., deploying a single static directory) remain simple.

### Alternatives rejected

- **Keep Dokku behind a `ContainerDeployer`:** Keeps an extra container, SSH trust/host-key management, and `uncertain` SSH failure modes without supporting scale-to-zero or multi-unit routing. Rejected.
- **One Nginx container per static deployment with scale-to-zero:** Still requires Docker image builds, Docker socket access, and cold-start latency for plain static files. Rejected.
- **MinIO as bundled S3:** MinIO Community Edition (`minio/minio`) was archived in April 2026 and is no longer maintained. Rejected in favor of RustFS (Apache-2.0) behind a generic S3 adapter.
- **In-platform Git cloning and build runners:** Significantly widens security surface (arbitrary untrusted code execution during build), compute requirements, and queue complexity. Deferred; upload-first remains the model.
- **Firecracker microVMs as the initial container runtime:** Requires `/dev/kvm`, which is unavailable on many self-hosted VPS providers. Can be added later as another `RuntimeDeployer` + `RuntimeAdapter` plugin if untrusted multi-tenant isolation is needed.

## Invariants preserved

- **Generation-checked, epoch-fenced alias routing:** All guarantees in `docs/decisions/deployment-alias-routing.md` remain unchanged, including commit-time epoch/credential checks, tombstones returning fixed 404, and database-restore epoch rotation.
- **Immutable deployments & atomic activation:** All units in a deployment are prepared before the deployment manifest is published to `apps/router`. Promotions switch aliases by `deployment_id` without rebuilding or re-preparing units.
- **Scoped HTTP hardening:** `static` routes retain strict `GET`/`HEAD`/`OPTIONS` enforcement, zero request body, `X-Launchpad-Deployment`, `X-Content-Type-Options: nosniff`, and canonical path confinement. Dynamic routes (`workerd`, `container`) allow full HTTP methods and bounded streaming bodies with explicit timeouts.
- **No arbitrary upstream URLs:** The router only dispatches to controller-owned deployment unit targets registered through the authenticated control plane.
- **Pin-aware deletion:** Deleting a deployment checks `isDeploymentPinned`, tombstones the deployment route in `apps/router` first (immediate 404), then removes each unit's backing storage/runtime resources.
