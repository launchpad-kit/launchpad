# Deployment hostname template: `-deploy`

## Assessment

- **Kind:** Small-to-medium (one default value and the examples/tests that assert it).
- **Risk tier:** High: the default changes a public deployment URL shape. The change is easy to
  revert, but existing preview URLs are user-visible.
- **What changes:** the default `LAUNCHPAD_DEPLOYMENT_HOSTNAME_TEMPLATE` in the controller/worker
  service layer and the router matcher, plus design, Compose and test examples.
- **Unknowns:** none. Existing deployment rows keep their allocated hostnames; allocation is
  immutable.
- **Undo:** restore the previous default. No schema or data migration.

## Goal

New deployments allocate `<slug>-<id>-deploy.<apps-domain>` by default instead of
`<slug>-<id>-preview.<apps-domain>`. Aliases are unchanged (`view-<slug>-<id>`).

## Compatibility

- Existing deployments keep their recorded hostnames; this change does not rename them.
- The router forwards hosts matching the configured template. After an upgrade, a deployment
  allocated under the old default is not forwarded unless the operator sets the old template or
  uses an alias to it. Aliases keep working because their stored route targets the recorded
  deployment hostname.
- An installation holding both shapes must choose one template for the router; the other shape
  needs a direct Dokku ingress or an alias. A future release could accept a list of legacy
  templates.
- Document the change in the release notes.

## Checks

- Unit tests for both default constants and the rendered hostname.
- Router matcher/config tests use the new default.
- `omni -i run check test build` and `check:compose`.
- Local stack smoke test with a newly deployed example: the `-deploy` preview and its alias both
  return 200.
