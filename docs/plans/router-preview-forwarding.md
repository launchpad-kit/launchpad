# Router preview forwarding

## Assessment

- **Kind:** Large (public routing contract, two packages, production Compose, release).
- **Risk tier:** High. `apps/router/**` and `packages/alias-router/**` are always-High in
  `docs/risk-overrides.md`; the change also affects deployment-facing behavior.
- **How much changes:** router host settings, the router data handler and its tests, the
  production Compose router environment, and operator/design documentation. No database schema,
  controller, worker or Dokku change.
- **How much is unknown:** low. The router already owns the upstream connection and the
  deployment hostname template is a pure, existing concept in `packages/services`.
- **How hard to undo:** easy before a release: revert the image and Compose setting. No persistent
  state or migration is added. After cutover, aliases continue to work with the previous image;
  previews need either the previous ingress split or the new image.
- **Collaborators/time:** one author; independent review is required at High risk before release.

## Goal and finish line

The router's public data plane serves both hostname shapes without an edge dispatcher:

- **Deployment preview** (fixed pointer): `<deployment-template>.<apps-domain>` is forwarded to
  `LAUNCHPAD_APPS_PROXY_URL` (Dokku) with the original `Host`, so Dokku serves the immutable
  deployment app.
- **Alias** (ref): a bound alias route is forwarded to its target deployment hostname, as today.
- Unknown/malformed hosts keep the fixed `404`; an alias tombstone still returns `404` and never
  falls through to the preview path.
- Router state is unavailable → fixed `503`, as today.

Done when an integration stack with `*.sites.example.net` pointed at the router serves both the
example deployment host and the example alias host, and the unit/integration/checks pass.

## Worked example

Given `LAUNCHPAD_APPS_DOMAIN=sites.example.net` and the default
`LAUNCHPAD_DEPLOYMENT_HOSTNAME_TEMPLATE={slug}-{id}-preview`:

| Host                                               | Alias route?                                            | Result                                             |
| -------------------------------------------------- | ------------------------------------------------------- | -------------------------------------------------- |
| `demo-abc1234567-preview.sites.example.net`        | no                                                      | upstream `dokku:80` with the same Host → Dokku 200 |
| `view-demo-abc1234567.sites.example.net`           | yes, target `demo-abc1234567-preview.sites.example.net` | upstream `dokku:80` with target Host → Dokku 200   |
| `view-demo-abc1234567.sites.example.net` withdrawn | yes, no target                                          | fixed `404`, no upstream                           |
| `probe.sites.example.net`                          | no, does not match template                             | fixed `404`, no upstream                           |
| `DEMO-ABC1234567-PREVIEW.SITES.EXAMPLE.NET:443`    | no                                                      | canonicalized then preview path                    |
| store read fails                                   | —                                                       | fixed `503`                                        |

If the deployment's Dokku app is deleted, the router still forwards the matching preview host and
Dokku returns its own 404. The router holds no preview state, so there is nothing stale to retire.

## Design

1. Add a pure matcher for the deployment hostname template in
   `packages/alias-router/src/host/deployment-template.ts`.
    - Reads `LAUNCHPAD_DEPLOYMENT_HOSTNAME_TEMPLATE` (default `{slug}-{id}-preview`).
    - Validates the same shape as the controller/worker: exactly one `{slug}` and one `{id}`,
      lowercase literals, no leading/trailing hyphen, reserved `xn--` form refused, label and
      total length bounded; appends the configured apps domain.
    - Produces an anchored `RegExp` and fails startup on invalid input.
2. Add `deploymentHostname` to `RouterHostConfig` and pass it through `startRouter`.
3. In `createDataHandler`, keep the alias route lookup first. If a route record exists, it is
   authoritative: a target is served, a tombstone is `404`. If no record exists and the host
   matches the deployment template, forward with `hostname = host` (the original Host). Otherwise
   return the fixed `404`.
4. Pass `LAUNCHPAD_DEPLOYMENT_HOSTNAME_TEMPLATE` to the router in `docker-compose.yaml`. The
   controller/worker already share this setting, so one value keeps preview hostnames consistent.
5. Document the router as the single apps data plane in `docs/production-compose.md`,
   `docs/design/deployment-modes.md`, `apps/router/README.md` and the example ingress notes.

### Alternatives rejected

- **Worker registers every deployment with the router + a retire operation.** It adds router
  state, a new control capability, deletion/retirement semantics and a backfill for existing
  deployments. It duplicates Dokku's authority and can serve a deleted app until retirement.
- **An edge host dispatcher (Caddy).** It works, but the user wants the behavior in Launchpad;
  it also adds a component and a second routing policy to keep in sync with the templates.

## Steps and checks

1. Matcher + config + tests. Check: `omni -i run test:unit -p @launchpad-kit/alias-router`
   and `check:types`.
2. Data handler + tests (preview, alias precedence, tombstone, unknown, canonicalization,
   upstream failure). Check: the same unit suite.
3. Wire `startRouter` and production Compose. Check: `omni -i run test:unit -p @launchpad-kit/router`,
   `check:compose`, and a local stack smoke test with the built router image.
4. Documentation and version. Check: full `omni -i run check test build`; independent High-risk
   review before release.

## Security note

The router forwards a matching preview host to Dokku; Dokku's vhost is the publication point. This
change does not alter deployment lifecycle. A deployment that configures and loads its app but
fails verification can leave that app and domain in place, so its preview is reachable — the same
exposure an operator had when routing previews directly to Dokku. Verification-gated exposure
(register on success) and failed-app cleanup are a separate lifecycle change. Operators who
require previews hidden until verification should not route the apps wildcard to the router until
that follow-up lands.

## Undo

Revert the router image and the Compose template setting. No schema or data changes. With the
previous image, preview hosts need the previous ingress split (or they 404); aliases are
unaffected.

## Release

This is a behavior change in the router's public data plane. Ship it as a new pre-1.0 release
(`0.1.0-rc.2` unless release review chooses otherwise), with the router and Compose changes in one
change. Publishing still follows `docs/releasing.md`: release PR, `v<semver>` tag, release
environment approval. Local images can be built for the smoke test before publishing.
