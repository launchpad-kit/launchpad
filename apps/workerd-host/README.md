# Workerd Host

Self-hosted `workerd` runtime host for Launchpad's `workerd` (WinterCG / V8 isolate) runtime.

## Endpoints

- **Control plane** (`LAUNCHPAD_WORKERD_CONTROL_LISTEN`, default `0.0.0.0:8788`):
    - `GET /healthz` — liveness probe.
    - `PUT /v1/workers/:workerId` — registers or updates a worker (`{ bundleKey, compatibilityDate, entrypoint, env }`).
    - `GET /v1/workers/:workerId` — inspects a registered worker (`200` or `404`).
    - `DELETE /v1/workers/:workerId` — stops any running isolate and removes the registration (`204` or `404`).
- **Data plane** (`LAUNCHPAD_WORKERD_DATA_LISTEN`, default `0.0.0.0:8787`):
    - Dispatches HTTP requests by `X-Launchpad-Worker-Id` to lazily started, single-flight `workerd serve` isolates listening on loopback, with idle reaping (`LAUNCHPAD_WORKERD_IDLE_TIMEOUT_MS`, default `300000`).

## Configuration

- `LAUNCHPAD_WORKERD_STATE_FILE`: SQLite registration database path (default `/state/workers.sqlite`).
- `LAUNCHPAD_WORKERD_BINARY`: path to the `workerd` binary (default `/usr/local/bin/workerd`).
- `LAUNCHPAD_WORKERD_TOKEN_FILE`: optional mode-0600 bearer token file for authenticating control requests.
- `LAUNCHPAD_BLOB_STORE` (`fs` or `s3`) + `LAUNCHPAD_DATA_DIR` / `LAUNCHPAD_S3_*` settings matching the worker.
