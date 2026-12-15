# Launchpad

Self-hostable, composable multi-runtime deployment platform (`static`, `workerd`, `container`) with immutable deployments and generation-checked alias routing.

The controller provides operator login, organizations, members, projects, optional email invitations and recovery, encrypted per-project/per-unit environment variables and secrets, and an OpenAPI reference. Deployments are switched off by default (`LAUNCHPAD_DEPLOYMENTS`); when enabled, apps, artifact uploads, immutable multi-runtime deployments, and guarded deletion work through the API, dashboard, CLI, MCP, and worker. With aliases enabled separately, promote an existing deployment to a stable hostname without rebuilding it. See the [deployment guide](docs/deployments.md).

Nothing is published or deployed from this repository's CI except by one gated workflow, `.github/workflows/release.yaml`, which runs only when a maintainer pushes a `v<semver>` tag and waits for approval of the `release` environment (see the [release publishing decision](docs/decisions/release-publishing.md) and [releasing](docs/releasing.md)). See [Architecture](#architecture) below, [the controller README](apps/controller/README.md), [the worker README](apps/worker/README.md), and [the router README](apps/router/README.md).

## Runtimes and storage

Every deployment is an immutable manifest of `1..N` named runtime units and ordered route rules (`prefix`, `filesystem`, `fallback`) served behind one hostname by `apps/router`:

- **`static`** — served directly from `BlobStore` by `apps/router` (0 containers, `GET`/`HEAD`/`OPTIONS`, SPA fallback, `ETag` 304, `X-Launchpad-Deployment`, `X-Content-Type-Options: nosniff`).
- **`workerd`** — WinterCG / V8 isolate runtime for serverless APIs and SSR via a shared self-hosted `workerd` service.
- **`container`** — arbitrary workloads via the Docker/Podman Engine HTTP API (digest-pinned images, hardened `HostConfig`, single-flight scale-to-zero wake-on-request and idle reaper).
- **`BlobStore`** (`packages/blob-store`) — local filesystem by default (0 extra services) or any S3-compatible object store (RustFS recommended for self-hosting; compatible with SeaweedFS, Garage, Cloudflare R2, and AWS S3).

See [docs/decisions/multi-runtime-deployments.md](docs/decisions/multi-runtime-deployments.md).

## Run it locally

To try the controller, dashboard, and CLI on your own machine, follow [run Launchpad on your machine](docs/local-quickstart.md): a development server, any PostgreSQL 17, and one seed command (`omni -i run local:seed`). To run the full Compose stack locally, see [deploy a site on your machine](docs/local-deploy.md). To develop the apps on the host against PostgreSQL, Adminer, Mailpit, and the router in Docker, follow [develop against local infrastructure](docs/local-dev-infra.md) (`omni -i run dev:infra:up`).

## Configuration

`docker-compose.yaml` defines the production-shaped stack (PostgreSQL, controller, worker, router, and opt-in `admin` profile); see [production Compose](docs/production-compose.md). No service mounts the host Docker socket by default. Copy the example and replace every `CHANGE_ME`:

```sh
cp docker-compose.env.example docker-compose.env
```

`docker-compose.env` is ignored by Git and excluded from Docker build contexts. Pass `--env-file docker-compose.env` on every Compose command; exported shell variables override values in the file.

Validate the configuration without starting anything:

```sh
docker compose --env-file docker-compose.env -f docker-compose.yaml --profile admin config --quiet
```

## Architecture

The workspace follows Pureform's Bun/Omni layout:

```text
apps/
  controller/      TanStack Start + React, mounted Elysia 2 RC API, Skeleton 5, admin CLI
  worker/          Deployment worker (RuntimeDeployer registry: static, workerd, container)
  router/          Authoritative multi-runtime data plane & private control plane (SQLite)
  cli/             Bun CLI: profiles, projects, apps, deployments, aliases
  mcp/             Local stdio MCP server (read-only by default)
packages/
  auth/            Better Auth configuration, operator setup and recovery, mailer
  blob-store/      BlobStore abstraction (local filesystem default + SigV4 S3 / RustFS)
  alias-router/    Durable SQLite routing authority + RuntimeAdapter registry
  contracts/       Versioned API and manifest shapes (zod only, browser-safe)
  sdk/             Browser-safe HTTP client for the API, authenticated with an API key
  client-core/     Profiles and credential store shared by the CLI and MCP
  services/        Framework-independent services, authorization, AES-256-GCM env/secrets
  database/        Kysely on Bun SQL, forward-only migrations
  tsconfig/        Shared TypeScript configuration
  vite-config/     Shared package build configuration
  vitest-config/   Shared test configuration
omni/
  generators/      TypeScript scaffolding
  presets/         Shared Omni project tasks
tooling/           Repository-wide Omni tasks and checks
```

Dependencies, docs, and skills can be installed without launching anything:

```sh
bun install --frozen-lockfile
omni remote-sources install && omni projection sync
omni -i run check test build
```

Omni is the entrypoint for every task; see [CONTRIBUTING.md](CONTRIBUTING.md#tasks), [tooling](docs/tooling.md), [package patterns](docs/patterns/README.md), and [deployments](docs/deployments.md).

## License

Launchpad is licensed under the [Apache License 2.0](LICENSE).
