# Deployment worker

The worker stays idle and healthy with `LAUNCHPAD_DEPLOYMENTS=off` (the default). It does not connect to PostgreSQL, `BlobStore`, or the router in that mode.

With deployments enabled, it claims queued jobs and executes the fenced 3-step pipeline (`prepare` → `publish` → `verify`) through its pluggable `RuntimeDeployerRegistry`:

- **`static` (`createStaticDeployer`)** — validates and extracts uploaded `.tar.gz` archives into `BlobStore` under `sites/<compactId>/` (0 containers, no Docker socket).
- **`workerd` (`createWorkerdDeployer`)** — validates JS/Wasm bundles, uploads them to `BlobStore`, injects decrypted immutable unit env vars (`deployment_unit_env`), and registers the worker with the shared `workerd` control plane (enabled when `LAUNCHPAD_WORKERD_CONTROL_URL` is set).
- **`container` (`createContainerDeployer`)** — creates hardened containers via the Docker/Podman Engine HTTP API (digest-pinned images only, `CapDrop: ["ALL"]`, `no-new-privileges:true`, `ReadonlyRootfs`, memory/CPU/PIDs limits, `scale: "zero" | "always"`, enabled when `LAUNCHPAD_CONTAINER_ENGINE_SOCKET` or `LAUNCHPAD_CONTAINER_ENGINE_URL` is set).

Once units are prepared, the worker publishes the immutable `DeploymentManifest` to `apps/router` over its authenticated private control plane and probes the deployment hostname through `apps/router`.

For queued deletions, the worker runs `unpublish` (tombstoning the deployment in `apps/router` for an immediate fixed `404`) followed by `remove-units` (cleaning up `BlobStore` prefixes, `workerd` registrations, and containers).

When `LAUNCHPAD_RETENTION_EXPIRY=on` is set (off by default), the worker recovers any interrupted artifact collections at startup and runs a periodic sweep (`LAUNCHPAD_RETENTION_SWEEP_INTERVAL`, default `5m`) that queues `reason: "expired"` deletions for finished, unpinned deployments past `max(preview_expires_at, last_unpinned_at + LAUNCHPAD_ROLLBACK_RETENTION)` and runs artifact GC (`collectArtifacts` + `sweepOrphanArtifactFiles`) using `LAUNCHPAD_ARTIFACT_RETENTION` (default `7d`).

Run enabled workers under a supervisor that restarts them on failure. If a database operation stalls past the worker's deadline, the worker cancels dispatch, closes its PostgreSQL connections, and exits nonzero. Restarting never replays an unconfirmed remote effect.

## Run it on the host

For development, `omni -i run dev -p @launchpad-kit/worker` runs `bun --watch src/index.ts` in `apps/worker` and loads `apps/worker/.env.local` (see [develop against local infrastructure](../../docs/local-dev-infra.md)). `LAUNCHPAD_DATA_DIR` must match the controller's (and router's when using filesystem `BlobStore`), or configure S3/RustFS via `LAUNCHPAD_BLOB_STORE=s3`.

## Tests

- Unit tests (no infrastructure): `omni -i run test -p @launchpad-kit/worker`
- Integration tests (disposable PostgreSQL + real in-process router & `BlobStore`, 0 containers): `omni -i run test:integration -p @launchpad-kit/worker`
