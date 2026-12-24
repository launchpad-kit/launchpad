# Deploy apps and sites

For an instance operator or automation with an API key. Deployments are **off by default**. They need
the controller, router, and worker configured as in [install](install.md) (step 6), and a
[backup/restore rehearsal](restore.md). Static deployments run with **0 containers** directly from `BlobStore`. The worker and router also
include pluggable `workerd` and scale-to-zero `container` runtimes dispatched from persisted
`deployment_unit` rows; the current HTTP/CLI shorthand creates a single static `web` unit by default.

## Model

An **app** belongs to a project. Each **deployment** is a new immutable release with its own permanent
hostname and immutable `DeploymentManifest` (one or more named runtime units + ordered `prefix`,
`filesystem`, and `fallback` route rules). A deployment is never redeployed in place, and a failed one
never touches another. An app has at most one unfinished
deployment; quotas limit apps and retained deployments (`LAUNCHPAD_MAX_APPS`,
`LAUNCHPAD_MAX_DEPLOYMENTS_PER_APP`, `LAUNCHPAD_MAX_DEPLOYMENTS`). Aliases can be created
(`POST /apps/{appId}/aliases` with `{"slug":"prod"}`, `app:alias:manage`, needs `LAUNCHPAD_ALIASES=on`)
and then pointed at any succeeded deployment of the same app (see [Promote](#promote-an-alias)).
Automatic expiry is **off by default** (`LAUNCHPAD_RETENTION_EXPIRY=off`), so manual deletion works independently while scheduled cleanup is disabled. Setting `LAUNCHPAD_RETENTION_EXPIRY=on` on the worker enables periodic sweeps (`LAUNCHPAD_RETENTION_SWEEP_INTERVAL`, default `5m`) that queue deletion (`reason = expired`) for finished, unpinned deployments past `max(preview_expires_at, last_unpinned_at + LAUNCHPAD_ROLLBACK_RETENTION)` and collect eligible artifact archives past `LAUNCHPAD_ARTIFACT_RETENTION` (default `7d`). Any alias or open promotion operation pins its possible targets regardless of an earlier preview deadline.

Keys need `app:read`, `app:deploy`, `app:delete`, `app:promote` or `app:alias:manage`. An owner or
admin who signed in within the last 15 minutes can issue the key in the organization dashboard or through
`POST /api/v1/organizations/{orgId}/api-keys` (see
[the controller README](../apps/controller/README.md)). A key never exceeds its creator's role (viewer reads;
deployer creates apps, deploys and deletes). A project-limited key reaches only its projects and may deploy
only archives uploaded through the app's project.

## Deploy from the dashboard or CLI

In the organization dashboard's **Apps and deployments** section, create or choose an app.
Upload a `.tar.gz` containing `index.html` at its root, then choose **Deploy to a new preview URL**.
Refresh to watch it progress. Open the preview after it succeeds. To move traffic, create or select
a stable alias, choose the target deployment, and confirm **Promote**. Choose an older retained
deployment in the same form to roll back. The alias and operation history show pending and
uncertain states independently of deployment status.

From the CLI (substitute IDs from the command output):

```sh
launchpad artifact upload "$PROJECT" ./dist --directory  # record the artifact ID
launchpad app create "$PROJECT" web                     # record the app ID
launchpad app deploy "$APP" --artifact "$ARTIFACT" --ttl 7d
# Or deploy a workerd / container / multi-unit deployment (note: the current artifact
# upload path still requires a root index.html alongside the worker entrypoint, and
# container images must be digest-pinned with @sha256:<64-hex> and run read-only rootfs):
launchpad app deploy "$APP" --artifact "$ARTIFACT" --runtime workerd --entrypoint index.js
launchpad app deploy "$APP" --artifact "$ARTIFACT" --runtime container --image ghcr.io/org/api@sha256:... --port 8080
launchpad app deploy "$APP" --artifact "$ARTIFACT" --units-file ./units.json
launchpad deployment get "$DEPLOYMENT"
launchpad alias create "$APP" prod
launchpad alias list "$APP"                             # read reservedGeneration and alias ID
launchpad alias promote "$ALIAS" "$DEPLOYMENT" --expected-generation 0 \
  --idempotency-key release-42 --confirm
launchpad alias operations "$ALIAS"
```

Use `--allow-deploy` for an MCP client to deploy an already uploaded artifact and `--allow-promote`
independently for promotion. Both need an explicit project allowlist, exact IDs, and
`confirm: true`; see [MCP startup and tools](../apps/mcp/README.md#tools).

## HTTP example

```sh
API=https://controller.example/api/v1/organizations/$ORG
H="authorization: Bearer $LAUNCHPAD_API_KEY"

# 1. Upload a gzip tar archive with index.html at its root.
tar -C ./site -czf site.tgz .
curl -sS -H "$H" -H 'content-type: application/gzip' --data-binary @site.tgz \
  "$API/projects/$PROJECT/artifacts"                  # -> { "id": "<artifact>", ... }

# 2. Create an app once.
curl -sS -H "$H" -H 'content-type: application/json' -d '{"slug":"web"}' \
  "$API/projects/$PROJECT/apps"                       # -> { "id": "<app>", ... }

# 3. Queue a deployment (202, status "queued"). Add "spa": true for single-page-app fallback.
curl -sS -H "$H" -H 'content-type: application/json' \
  -d '{"artifactId":"<artifact>","ttl":"7d"}' "$API/apps/<app>/deployments"

# 4. Follow it. Status goes queued, preparing, building, deploying, verifying, succeeded.
curl -sS -H "$H" "$API/deployments/<deployment>"
curl -sS -H "$H" "$API/deployments/<deployment>/events?after=0"
```

The response carries the deployment's own `hostname`; point DNS (or your private routing, see
[access](access.md)) at the router data plane (`apps/router`). `failed`, `cancelled` and `succeeded` deployments can be deleted.

## Promote an alias

An alias is a stable hostname of its own. It points at nothing until you promote a deployment to it, and
promotion never happens implicitly. This needs `LAUNCHPAD_ALIASES=on` on the controller **and** the worker, which also
needs the router settings ([install](install.md) step 6).

```sh
# 1. Create the alias once (it starts unbound: a fixed 404).
curl -sS -H "$H" -H 'content-type: application/json' -d '{"slug":"prod"}' "$API/apps/<app>/aliases"

# 2. Point it at a succeeded deployment. Idempotency-Key is required; expectedGeneration is the
#    alias's reservedGeneration that you last read ("0" for a new alias). 202, status "queued".
curl -sS -H "$H" -H 'content-type: application/json' -H 'Idempotency-Key: release-42' \
  -d '{"targetDeploymentId":"<deployment>","expectedGeneration":"0"}' \
  "$API/aliases/<alias>/promotions"

# 3. Follow it. Status goes queued, applying, verifying, succeeded.
curl -sS -H "$H" "$API/aliases/<alias>/operations"      # newest generation first
curl -sS -H "$H" "$API/aliases/<alias>"                  # state, targetDeploymentId, generations
```

A key needs `app:promote`; withdrawing needs `app:alias:manage`, and the two are not interchangeable.
The same `Idempotency-Key` with the same body returns the same operation; with a different body it is a 409.
A stale `expectedGeneration` is a 409 as well: read the alias again. To roll back, promote an older
deployment. The worker sends the route to the router, reads it back, probes the alias hostname for the
deployment's identity, and only then commits. Traffic can switch as soon as the route is sent, before the
operation reaches `succeeded`; until it settles, both the previous and the new target stay pinned and cannot
be deleted. Withdraw an alias (its hostname then answers a fixed 404 and stays reserved):

```sh
curl -sS -X DELETE -H "$H" -H 'content-type: application/json' -H 'Idempotency-Key: retire-1' \
  -d '{"expectedGeneration":"3"}' "$API/aliases/<alias>"   # 202
```

If the router's reply is lost or late, the operation becomes `reconciliation-needed` and the alias
`binding-uncertain` or `withdrawal-uncertain`: it refuses new requests and keeps its targets pinned. Read the
router, then record what you found; the command re-reads the exact route and queues a correction:

```sh
bun .output/admin.mjs promotion-reconcile --operation <id> --target <deployment> \
  --i-have-verified-the-router-by-exact-route          # or --withdraw
```

## Attach a custom domain

Custom domains let an app serve traffic on an external hostname (both subdomains such as `app.example.com`
and apex domains such as `example.com`). This requires `LAUNCHPAD_ALIASES=on` and
`LAUNCHPAD_CUSTOM_DOMAINS=on` on the controller (see [install](install.md) for `LAUNCHPAD_CUSTOM_DOMAIN_*`
and router TLS options).

1. **Attach the hostname** (`app:alias:manage`): returns a DNS TXT verification token and routing target hint
   (`CNAME` for subdomains, `A`/`ALIAS` for apex domains). Pending claims do not lock out other orgs from
   verifying the same hostname.

    ```sh
    launchpad domain add "$APP" app.example.com
    # or via API:
    curl -sS -H "$H" -H 'content-type: application/json' \
      -d '{"hostname":"app.example.com"}' "$API/apps/<app>/custom-domains"
    ```

2. **Publish the DNS TXT record and verify** (`app:alias:manage`): add `_launchpad.<hostname>` with
   value `launchpad-verify=<token>` (from `dns.txtRecordName` / `dns.txtRecordValue`), then trigger
   verification. Once verified, the domain is claimed and can be promoted using the standard alias
   promotion endpoint (`POST /aliases/{domainId}/promotions` or
   `launchpad alias promote <domainId> <deployment>`).

    ```sh
    launchpad domain verify "$DOMAIN_ID"
    ```

3. **Withdraw** (`app:alias:manage`): withdrawing an unbound custom domain succeeds immediately (`200`);
   withdrawing a bound custom domain queues a fenced router withdrawal (`202`) using `expectedGeneration` and
   an `Idempotency-Key`. Once withdrawn, the hostname can be reclaimed by another app or organization after
   re-verifying DNS ownership.

    ```sh
    launchpad domain withdraw "$DOMAIN_ID" --expected-generation 1 --idempotency-key retire-cd-1 --confirm
    ```

## Shut down an app

```sh
curl -sS -X DELETE -H "$H" "$API/apps/<app>"   # 202; repeat it to continue
```

Admins and owners only; a key needs all of `app:delete`, `app:alias:manage` and `app:promote`. The app stops
accepting deployments and promotions, every bound alias is withdrawn, and **only after the worker has
verified every route is gone** is each deployment deleted. Nothing is destroyed while a route is live or
uncertain. The response lists what was queued and what still blocks it (`blockedBy`); repeat the request until
it answers 404, which for an app whose shutdown you started means it is finished (a deleted app is no longer
readable). Its identity, hostnames and Dokku names stay reserved forever.

## Delete

```sh
curl -sS -X DELETE -H "$H" "$API/deployments/<deployment>"   # 202
```

Only a finished deployment can be deleted. The worker tombstones the deployment in `apps/router`
(immediate fixed `404`), removes each unit's backing storage/runtime resources (`BlobStore` prefix,
`workerd` registration, or container), and marks it `deleted`. Reads then show `desiredState`
`deleting` and then `deleted`. The deployment's hostname stays reserved forever.

## Runtime settings and quotas

Instance operators and organization admins can inspect and override operational limits and feature toggles at runtime across four scopes: **global → organization → project → app**. Environment variables (`LAUNCHPAD_*`) remain the fallback when no database override exists.

- **Built-in settings (12 keys):** `deployments.maxPerApp`, `deployments.autoEvictOnMax`, `deployments.maxPerOrg`, `deployments.defaultTtlSeconds`, `deployments.maxTtlSeconds`, `apps.maxPerOrg`, `aliases.maxPerApp`, `aliases.maxPerOrg`, `customDomains.maxPerApp`, `customDomains.maxPerOrg`, `retention.rollbackSeconds`, and `retention.artifactSeconds`.
- **Child policies & clamping:** A parent scope can set `childPolicy` to `editable`, `locked`, or `hidden` (monotonically restricting descendants). Lower scopes are clamped by parent ceilings (`max`), floors (`min`), and `boolean-disable-only` flags at read time, so tightening an org or global limit takes effect immediately.
- **Auto-eviction:** Enabling `deployments.autoEvictOnMax` lets new deployments past `deployments.maxPerApp` automatically queue the oldest unpinned, finished deployments for deletion (`reason = evicted`) when deletion backlog capacity allows.
- **Access & scopes:** Global settings require an instance operator session (recent session for writes). Organization, project, and app settings use the organization role matrix and API key scopes `settings:read` (list/get) and `settings:manage` (update/reset).
- **CLI & MCP:** Use `launchpad settings list|set|reset` (with `--global`, `--org`, `--project`, `--app`, and `--child-policy`). MCP exposes read-only `get_settings` by default, and `set_setting` / `reset_setting` only when started with `--allow-settings-manage`, an explicit `--allowed-projects` allowlist, and `confirm: true`.

## When the worker cannot confirm something

If a publish or runtime step ends uncertain (a lost reply, a worker killed mid-step), the deployment becomes
`reconciliation-needed` and blocks its app; a held deletion keeps `desiredState` `deleting` and a
`deletion-reconciliation-needed` event. Nothing retries these automatically. An org admin or owner
who signed in within the last 15 minutes can select **Request operator review** on the held
deployment or routing operation. The request records who asked and for which resource, but does
not provide evidence, queue a correction or release pins. API keys cannot request it.

The instance operator can read the latest 100 requests with
`bun .output/admin.mjs reconciliation-requests`. This is audit history, not a live work queue:
recheck whether the work is still held. For a routing operation, use `promotion-reconcile` above.
For deployment or deletion, check the runtime state **by exact name**, then record what you saw:

```sh
bun .output/admin.mjs deployment-reconcile --deployment <id> \
  --outcome failed-clean --i-have-verified-by-exact-name
```

Outcomes: `succeeded` (deployment: it serves its recorded manifest; deletion: its runtime resources are gone),
`failed-clean` (deployment: nothing of it exists; deletion: resources were not removed), `failed-owned`
(deployment: its resources exist, so a later deletion may remove them) and `abandon` (deployment; nothing
unrecorded is ever destroyed). The command never calls any runtime and is audited.

## Turn it off

Set `LAUNCHPAD_DEPLOYMENTS=off` on the controller and the worker and restart both: writes then answer 503
while reads still work, and the worker goes idle. Stop enabled workers before backing up, upgrading or restoring; after a restore, deployments stay refused until you
run `recovery-clear` ([restore](restore.md)).
