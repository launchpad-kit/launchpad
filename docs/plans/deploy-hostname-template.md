# Deployment hostname template: `-deploy`

## Assessment

- **Kind:** Small-to-medium (one default value and the examples/tests that assert it).
- **Risk tier:** High: the default changes a public deployment URL shape. The change is easy to
  revert, but existing preview URLs are user-visible.
- **What changes:** the default `LAUNCHPAD_DEPLOYMENT_HOSTNAME_TEMPLATE` in the controller/worker
  service layer and the router matcher, plus design, Compose and test examples.
- **Unknowns:** none. Existing deployment rows keep their allocated hostnames; allocation is
  immutable.
- **Undo:** restore the previous default for new allocations; no schema or data migration. Keep the
  router's two-shape matcher (template unset) so recorded `-deploy` hostnames stay reachable. If
  the router is fully reverted to the old single-shape matcher, existing `-deploy` URLs stop
  routing. Setting `LAUNCHPAD_DEPLOYMENT_HOSTNAME_TEMPLATE={slug}-{id}-deploy` restores those, but
  it then stops routing both newly allocated and recorded `-preview` hostnames. For those
  deployments, use an alias or a direct Dokku ingress until they are replaced; otherwise keep the
  two-shape router.

## Goal

New deployments allocate `<slug>-<id>-deploy.<apps-domain>` by default instead of
`<slug>-<id>-preview.<apps-domain>`. Aliases are unchanged (`view-<slug>-<id>`).

## Compatibility

- Existing deployments keep their recorded hostnames; this change does not rename them.
- With `LAUNCHPAD_DEPLOYMENT_HOSTNAME_TEMPLATE` unset, the router matches both the current
  `-deploy` shape and the legacy `-preview` shape. Existing preview URLs therefore stay reachable
  after the default change; aliases keep working because their stored route targets the recorded
  deployment hostname.
- If the apps domain is too long for the legacy template, the router omits the legacy matcher and
  matches only the `-deploy` shape on that domain. No legacy hostnames exist there because the
  previous default rejected that domain too.
- Setting the variable explicitly narrows the router to that one shape. An installation with a
  custom template must set it on controller, worker and router together.
- Document the default change and the unset-variable compatibility window in the release notes.

## Checks

- Unit tests for both default constants and the rendered hostname.
- Router matcher/config tests use the new default.
- `omni -i run check test build` and `check:compose`.
- Local stack smoke test with a newly deployed example: the `-deploy` preview and its alias both
  return 200.
