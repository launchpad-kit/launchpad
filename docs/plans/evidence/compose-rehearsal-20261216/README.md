# Production Compose rehearsal (0.1.0-rc.5 multi-runtime, Dokku removed) — 2026-12-16

Disposable verification of `docker-compose.yaml` on the `0.1.0-rc.5` multi-runtime architecture
(`postgres`, `controller`, `worker`, `router`, opt-in `admin`; zero Dokku service; zero Docker socket
mounts). The live deployment (`launchpad-prod` on ports `9080`, `9081`, and `32182`, plus all `lp-*`
containers) was not touched.

- **Base revision:** `4e4efe1807f9f176dbf7c184a82e1d4596ee7c74` (`v0.1.0-rc.5`, with local tooling, admin CLI, and doc updates applied before building)
- **Host versions:** Docker `29.10.1`, Compose `v5.8.1`, Buildx `v0.39.1`, Bun `1.4.4`

## Gaps found before updating and rehearsing

1. **Rehearsal preflight and runner were still Dokku-based:**
    - `omni -i run check:compose:rehearsal` failed immediately in `tooling/experiments/compose/preflight.ts` with `Supply two distinct unprivileged fixture ports.` because `preflight.ts` passed 5 ports to `planFixture` (which expects 2: `CONTROLLER_HOST_PORT` and `ROUTER_DATA_HOST_PORT`).
    - `tooling/experiments/compose/run.ts` allocated 5 ports, generated SSH keys and `known_hosts`, created a `dokku/` host bind, started `dokku`, ran `dokku network:set` / `dokku ssh-keys:add`, and waited on `dokkuIdle` / `dokku apps:exists` during cleanup.
    - `tooling/experiments/compose/scenario.ts` probed immutable deployments against the removed `PREVIEW_HTTP_HOST_PORT` instead of `ROUTER_DATA_HOST_PORT`.
    - `tooling/experiments/compose/inventory.ts` required `dokku apps:exists` output to confirm deployment deletion.
2. **Admin CLI flags and output still referenced Dokku:**
    - `recovery-clear` required `--i-have-checked-the-dokku-host` and `deployment-reconcile` required `--i-have-verified-dokku-by-exact-name`.
    - `check-restore` always printed `Dokku was not checked` even though Dokku checks were already removed.
    - `backup` manifest `excludes` and `restore` error text still named Dokku.
    - Updated to `--i-have-checked-the-host` and `--i-have-verified-by-exact-name`, removed `--i-have-checked-the-dokku-host`, `--i-have-verified-dokku-by-exact-name`, and `--no-dokku`, and removed `Dokku was not checked` from `check-restore` output.
3. **Operator documentation, local tooling, and baseline schema still referenced Dokku:**
    - Updated `docs/production-compose.md`, `docs/restore.md`, `docs/upgrade.md`, `docs/deployments.md`, `docs/drift.md`, `docs/local-deploy.md`, `docs/local-dev-infra.md`, `apps/controller/README.md`, `apps/worker/.env.local.example`, `apps/cli/README.md`, and `CONTRIBUTING.md`.
    - Updated `tooling/local-docker.ts`, `tooling/local-deploy.ts`, `tooling/dev-infra.ts`, and their fake hosts and unit/doc tests to match the Dokku-free `docker-compose.yaml` and `docker-compose.dev.yaml`.
    - Renamed `dokku_name_reservation` to `app_name_reservation` (`AppNameReservationTable`) in `packages/database/src/migrations/20261124_001_initial_schema.ts`, `packages/database/src/index.ts`, services, and tests.
4. **Remaining note outside this rehearsal:**
    - Live deployment `/home/rencedm112/Repositories/launchpad-prod/compose.yaml` diverges slightly from `docker-compose.yaml` by exposing `LAUNCHPAD_ENROLLMENT`, `LAUNCHPAD_SMTP_URL`, and `LAUNCHPAD_EMAIL_FROM` on `controller` and omitting `build:` sections.

## Results

### Part A: Baseline aliases-on rehearsal (`test:compose:rehearsal`)

- **Command:** `LAUNCHPAD_COMPOSE_REHEARSAL=1 omni -i run test:compose:rehearsal -p @launchpad-kit/tooling`
- **Project:** `lp-compose-ba91a1290f8f5d066f32ebc0`
- **Loopback ports:** `controller` `127.0.0.1:35677`, `router` `127.0.0.1:35157`
- **Elapsed:** `83.1s` (including full BuildKit build of all four images from local source)
- **Result:** **PASS** (see [`evidence.json`](evidence.json), [`resources.json`](resources.json), and [`cleanup.log`](cleanup.log))

| Step                                                                                                    | Result | Notes                                                                                                                         |
| ------------------------------------------------------------------------------------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `omni -i run check:compose`                                                                             | PASS   | Asserts `docker-compose.yaml` and `docker-compose.dev.yaml` shapes                                                            |
| `omni -i run check:compose:rehearsal`                                                                   | PASS   | Renders and validates disposable fixture model without starting anything                                                      |
| Local image build (`controller`, `worker`, `router`, `admin`)                                           | PASS   | Unique per-run tags under `lp-compose-ba91a1290f8f5d066f32ebc0/*:test`                                                        |
| First start (`postgres`, `router init`, `migrate`, `migrate --status`, `setup`, `create-user`, `up -d`) | PASS   | All 4 services healthy                                                                                                        |
| Private router-control TLS (`https://router:3081`)                                                      | PASS   | Trusted `200`, untrusted `UNABLE_TO_VERIFY_LEAF_SIGNATURE`, wrong-name `ERR_TLS_CERT_ALTNAME_INVALID`, plaintext `ECONNRESET` |
| Static site deployments (2 immutable releases)                                                          | PASS   | Both served `200` with matching `x-launchpad-deployment` header over `ROUTER_DATA_HOST_PORT`                                  |
| Alias bind, promote, withdraw                                                                           | PASS   | Bound to A, promoted to B with matching identity, withdrawn to `404`                                                          |
| API deployment deletion and exact-scope teardown                                                        | PASS   | Both deployments `deleted`; all fixture containers, networks, volumes, images, and bind files verified absent                 |

### Part B: Backup, verify-backup, fresh-database restore, and check-restore

- **Project:** `lp-rehearsal-br-117a8b9c86e089e2`
- **Loopback ports:** `controller` `127.0.0.1:45779`, `router` `127.0.0.1:34071`
- **Result:** **PASS**

| Step                                                                                                    | Result | Observed output / detail                                                                                                   |
| ------------------------------------------------------------------------------------------------------- | ------ | -------------------------------------------------------------------------------------------------------------------------- |
| Config render (`--profile admin config --quiet`)                                                        | PASS   | Exit 0                                                                                                                     |
| First start (`postgres`, `router init`, `migrate`, `migrate --status`, `setup`, `create-user`, `up -d`) | PASS   | `/api/health` 200, `/api/ready` 200, `GET /api/v1/status` `workers.state=ok`                                               |
| Static site deployment via API                                                                          | PASS   | `static-site-3tnvjkwqnf-deploy.sites.example.com` served `200` with matching `x-launchpad-deployment` header and HTML body |
| Stop writers (`worker`, `controller`) + `admin backup`                                                  | PASS   | `5 migrations, 1 archive(s)` written to `/backups/rehearsal-1`                                                             |
| `admin verify-backup /backups/rehearsal-1`                                                              | PASS   | `The backup verifies.`                                                                                                     |
| Fresh database + fresh `/data` volume + `admin restore --i-have-stopped-the-workers`                    | PASS   | `Restored the database (5 migrations applied) and 1 archive(s) copied (0 already there).`                                  |
| Post-restore `admin migrate --status`                                                                   | PASS   | `applied: 5, pending: 0`                                                                                                   |
| `admin check-restore`                                                                                   | PASS   | Exit 0, `0 archive(s) missing` (no Dokku message)                                                                          |
| `admin revoke-all-credentials --i-understand-this-signs-everyone-out`                                   | PASS   | `Revoked 2 session(s), 1 API key(s), 0 emailed token(s) and 0 open invitation(s).`                                         |
| `admin recovery-clear` (no flag)                                                                        | PASS   | Refused (exit 1) requiring `--i-have-checked-the-host`                                                                     |
| `admin recovery-clear --i-have-checked-the-host` (unrotated router)                                     | PASS   | Refused (exit 1) enforcing router epoch rotation (`The router's epoch has not changed since the restore began`)            |
| Teardown of rehearsal project only                                                                      | PASS   | Zero leftover `lp-compose-*` / `lp-rehearsal-*` containers, volumes, networks, or images; `launchpad-prod` untouched       |
