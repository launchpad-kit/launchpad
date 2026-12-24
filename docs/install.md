# Install a private Launchpad instance from built artifacts

For an instance operator preparing a **private** Linux/amd64 installation. This
guide wires the artifacts and explains the checks. A Compose
definition, run once on disposable infrastructure and **never as production**, of the whole stack is described in [production Compose](production-compose.md);
neither it nor this guide supplies TLS ingress, a BlobStore/router backup, or permission to expose
the controller publicly. Those are the [separate production follow-up](plans/production-compose-follow-up.md).

After enabling deployment and (optionally) alias routing, use the
[dashboard or CLI walkthrough](deployments.md#deploy-from-the-dashboard-or-cli)
to deploy to an immutable preview URL and separately choose whether to promote.

1. Provision one PostgreSQL database **owned by the runtime role** and a durable data
   volume (plus an S3/RustFS bucket if using `LAUNCHPAD_BLOB_STORE=s3`). Use one Launchpad database
   and data directory per installation. Provide a PostgreSQL client at least as new as the server for
   backups; `pg_dump`/`pg_restore` are not included in the controller image.
2. Build the images from the repository root with BuildKit:

    ```sh
    version="$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' package.json | head -n 1)"
    [ -n "$version" ] || { echo "could not read the version from package.json" >&2; false; }
    docker build --build-arg LAUNCHPAD_VERSION="$version" -f apps/controller/Dockerfile -t ghcr.io/launchpad-kit/launchpad-controller:local .
    docker build --build-arg LAUNCHPAD_VERSION="$version" -f apps/worker/Dockerfile -t ghcr.io/launchpad-kit/launchpad-worker:local .
    docker build --build-arg LAUNCHPAD_VERSION="$version" -f apps/router/Dockerfile -t ghcr.io/launchpad-kit/launchpad-router:local .
    docker build --target admin --build-arg LAUNCHPAD_VERSION="$version" -f apps/controller/Dockerfile -t ghcr.io/launchpad-kit/launchpad-admin:local .
    ```

    The fourth image is the one-off **operator image**: the controller's program and user plus
    the PostgreSQL 17 client tools that `backup` and `restore` need. Run it with
    `docker run --rm --env DATABASE_URL ... ghcr.io/launchpad-kit/launchpad-admin:local migrate --status`; it is never a service.
    The build argument records the version in backups and in the operator status; an image
    built without it reports `unknown`.

    These are local tags, not published images. (These names are the ones the Compose stack uses: with
    `LAUNCHPAD_IMAGE_TAG=local` it finds them; see
    [production Compose](production-compose.md#images-pull-a-release-or-build-locally).) Both images run as uid/gid 10001.
    Mount the **same** durable `/data` into both; a bind mount must be owned by
    10001:10001. Without an explicit mount, each gets a separate anonymous volume.
    See [tooling](tooling.md#configuration-and-containers) for image caveats.

    ```

    ```

3. Supply `DATABASE_URL`, `LAUNCHPAD_AUTH_SECRET` (at least 32 random characters),
   `LAUNCHPAD_BASE_URL` (the exact HTTPS origin used by browsers), and
   `LAUNCHPAD_DATA_DIR=/data` to the controller **at runtime**, never in an image.
   The directory must already be mounted/available; startup refuses missing storage.
   Readiness checks only that a plain directory exists, not that it is the intended
   shared volume. The image's anonymous `/data` volume also passes that check:
   verify the explicit mount and volume identity yourself.
   Keep the database and admin command private. Use
   [the controller settings reference](../apps/controller/README.md#configuration)
   for remaining values. The worker does not read database or router settings while deployments are off.
   An enabled worker may be given a name with `LAUNCHPAD_WORKER_NAME` (the deprecated `LAUNCHPAD_WORKER_ID` still
   works); it is the worker's lease owner, its heartbeat key and what logs show. It is optional: the default is
   the hostname. Give each worker its own (see [production Compose](production-compose.md#health-readiness-and-worker-status)).
4. Run `bun .output/admin.mjs migrate --status` in the controller image with
   `DATABASE_URL` set. On a fresh database, a nonzero exit with pending migrations
   is expected. Run `bun .output/admin.mjs migrate` explicitly, then run
   `migrate --status` again; it must report `pending: 0` and exit 0. Neither process
   migrates on startup. The controller refuses an incompatible schema.
5. Start the controller with its private listener connected to the database and
   shared volume. Verify `/api/health` (liveness) and `/api/ready` (readiness: database and data directory), then sign in after running
   `bun .output/admin.mjs setup --email <operator-address> --password-file <mode-600-file>`
   in the controller image with the auth settings. The mode-`0600` password
   file must be readable by the admin process (the stock image runs as UID
   `10001`; a host-owned `0600` file with another UID will not work). The health endpoint reports
   static metadata, **not** database or router readiness; use the signed-in
   operator-only `GET /api/v1/status` for runtime state.
6. Initialize the router state (`ghcr.io/launchpad-kit/launchpad-router:local`, see
   [the router guide](../apps/router/README.md)) once to create the control token file (mode 0600,
   owned by uid 10001), state directory, and epoch file before starting the router and enabling
   deployments.
7. Leave `LAUNCHPAD_DEPLOYMENTS=off` (the default) until private [routing](access.md)
   and a [backup/restore rehearsal](restore.md) have been checked. Keep router credentials available
   to the admin host for verified recovery. Off workers can stay stopped; they do not connect to
   PostgreSQL or the router. For an enabled worker set `LAUNCHPAD_DEPLOYMENTS=on`, the controller's
   `DATABASE_URL`, `LAUNCHPAD_DATA_DIR`, `LAUNCHPAD_BASE_URL`, `LAUNCHPAD_APPS_DOMAIN`, archive
   limits, `LAUNCHPAD_BLOB_STORE` (`fs` by default, or `s3` with `LAUNCHPAD_S3_*`), and optional
   dynamic runtime endpoints (`LAUNCHPAD_WORKERD_CONTROL_URL`, `LAUNCHPAD_CONTAINER_ENGINE_URL`).
   Allow at least 30 seconds for shutdown so the worker can signal and reap local work. Configure a
   supervisor to restart the worker if it exits after a stalled database operation. Each dispatch
   has a 290-second signal/lease deadline; an operation that does not observe the abort signal may
   remain active beyond that deadline before entering reconciliation, and work that cannot be
   confirmed is held for reconciliation. An interrupted effect may still be running; do not retry it
   by hand. See [deployments](deployments.md) for the API and reconcile commands.
   Router settings (`LAUNCHPAD_ALIAS_INSTANCE_ID`, `LAUNCHPAD_ALIAS_CONTROL_URL`,
   `LAUNCHPAD_ALIAS_PROBE_URL`, `LAUNCHPAD_ALIAS_CONTROL_TOKEN_FILE`,
   `LAUNCHPAD_ALIAS_ROUTER_EPOCH_FILE`) are used to publish deployment manifests and (when
   `LAUNCHPAD_ALIASES=on`) alias routes. `LAUNCHPAD_ALIAS_CONTROL_URL` requires HTTPS (or HTTP on
   loopback only). The token file must be a regular file (not a symlink) owned by the worker's user
   with mode 0600; a Kubernetes or Docker secret mounted as a symlink or root-owned 0444 is refused.
   With a private issuing CA, set `LAUNCHPAD_ALIAS_CONTROL_CA_FILE` to a read-only
   PEM CA bundle in both worker and admin environments. It requires an HTTPS
   control URL and affects only router-control requests, not app probes or other
   HTTPS traffic. The server certificate must match the control URL's hostname.
   The worker re-reads both files for each promotion, so
   after an offline router rotation update them before resuming workers (see the
   [router guide](../apps/router/README.md)). A promotion is held, never retried, when the router's
   reply is lost; an operator then runs `promotion-reconcile` after reading the router.
8. **Optional custom domains and pluggable TLS**:
    - Controller: set `LAUNCHPAD_CUSTOM_DOMAINS=on` (requires `LAUNCHPAD_ALIASES=on`), optional
      `LAUNCHPAD_CUSTOM_DOMAIN_CNAME_TARGET` (defaults to `LAUNCHPAD_APPS_DOMAIN`), and optional
      `LAUNCHPAD_CUSTOM_DOMAIN_APEX_IPV4` (IPv4 hint for apex `A`/`ALIAS` instructions). DNS ownership
      verification checks TXT records at `_launchpad.<hostname>` for `launchpad-verify=<token>`.
    - Router TLS (`apps/router`): `LAUNCHPAD_TLS_MODE` defaults to `off` (plain HTTP data plane behind your
      own proxy). Set `LAUNCHPAD_TLS_MODE=external` to expose the on-demand TLS ask endpoint
      (`GET /_tls/ask?domain=<host>` on `LAUNCHPAD_TLS_ASK_LISTEN`, loopback-only by default) for proxies
      like Caddy. Set `LAUNCHPAD_TLS_MODE=internal` to terminate HTTPS directly on
      `LAUNCHPAD_ROUTER_TLS_LISTEN` with SNI certificate selection (requiring a default certificate/key pair via
      `LAUNCHPAD_TLS_DEFAULT_CERT_FILE` and `LAUNCHPAD_TLS_DEFAULT_KEY_FILE`) and a pluggable
      `LAUNCHPAD_TLS_PROVIDER` (`none`, `acme` for built-in HTTP-01 Let's Encrypt/ACME, or `webhook` for an
      external issuer), storing encrypted private keys under `LAUNCHPAD_TLS_CERT_STORE_DIR` using
      `LAUNCHPAD_TLS_ENCRYPTION_KEY_FILE`.

If the status shows a schema mismatch, stop the processes, take a backup and
follow [upgrade](upgrade.md). Do not point a second installation at the same
router or data directory. See [onboarding](onboarding.md) for users and keys.
