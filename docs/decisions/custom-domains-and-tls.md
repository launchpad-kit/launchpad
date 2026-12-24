# Custom domains, DNS verification, and pluggable TLS termination

Date: 2026-12-24.
Status: **accepted direction (Slice 0 SNI spike passed on Bun 1.4.5)**.
Related plan: `docs/plans/custom-domains.md`.
Related decisions: `docs/decisions/deployment-alias-routing.md`.

## Context and decision

Launchpad currently routes immutable deployments and stable aliases only under a
single instance-configured `LAUNCHPAD_APPS_DOMAIN`, with permanent hostname
tombstones in PostgreSQL (`hostname_reservation`) and router SQLite
(`reservation`). External custom domains (both apex domains like `customer.com`
and subdomains like `app.customer.com`) require ownership admission, HTTPS
certificate lifecycle management, and safe re-attachment after withdrawal.

We decide:

1. **Support both external apex domains and subdomains**, while continuing to
   reject wildcards, IP literals, `LAUNCHPAD_APPS_DOMAIN` (+ its subdomains),
   and any host sharing the registrable domain of `LAUNCHPAD_BASE_URL`
   (`assertSeparateDomains`).
2. **Require DNS TXT ownership verification** (`_launchpad.<hostname>`) with a
   per-claim random token before a custom domain can be admitted to the router
   or issued a certificate.
3. **Evolve `app_alias` and reservation triggers for reclamation after confirmed
   withdrawal:** via a forward-only migration, add `kind` (`'generated'` |
   `'custom'`) and verification/TLS fields to `app_alias` so external custom
   domains directly reuse `promotion_operation`, `isDeploymentPinned`,
   `app-shutdown`, and reconciliation without duplicating routing state.
   Platform-generated `deployment` and `alias` (`kind = 'generated'`) rows keep
   permanent tombstones in `hostname_reservation`, while `kind = 'custom'` rows
   enforce active uniqueness only on verified, non-withdrawn rows
   (`UNIQUE (hostname) WHERE kind = 'custom' AND verification_state = 'verified' AND state <> 'withdrawn'`),
   so pending unverified claims never block competing organizations and winning
   verification/activation is atomic. Upon activation of a reclaimed hostname,
   the new `app_alias` row initializes its generation floor from the highest
   prior `reserved_generation` recorded for that hostname so its first promotion
   strictly exceeds the previous withdrawal generation. In router SQLite
   (`SCHEMA_VERSION = 3`), custom-domain ownership may transfer to a new
   `alias_id` only when the hostname's current route is already withdrawn
   (`target_deployment_id IS NULL`) and the incoming generation strictly exceeds
   the stored withdrawal generation, preserving the stale-write fence against
   delayed writes from prior owners.
4. **Make TLS termination and certificate provisioning pluggable in
   `apps/router`:**
    - `LAUNCHPAD_ROUTER_TLS_MODE=internal`: `apps/router` terminates HTTPS with
      dynamic SNI from an encrypted local cert store, populated by a pluggable
      `CertificateProvider` (`acme` HTTP-01, `webhook` external trigger, or
      `none`).
    - `LAUNCHPAD_ROUTER_TLS_MODE=external`: an external reverse proxy terminates
      TLS; `apps/router` exposes an internal `/_tls/ask?domain=<host>` admission
      check returning `200` only for verified active custom domains (`404`
      otherwise) so proxies such as Caddy `on_demand_tls` can automate Let's
      Encrypt without router-side TLS.

## Alternatives rejected

- **Parallel `custom_domain` table duplicating promotion/pinning state:** avoids
  touching `app_alias` triggers, but duplicates `promotion_operation`,
  `isDeploymentPinned`, `app-shutdown`, and reconciliation logic. Evolving
  `app_alias` cleanly in a forward-only migration preserves permanent tombstones
  for `kind = 'generated'` while sharing one routing engine.
- **Loosening permanent tombstones for generated hostnames:** weakens
  immutability guarantees for platform-generated deployment and alias hostnames.
  Rejected.
- **CNAME-only verification without DNS TXT:** vulnerable to dangling-DNS
  takeover and cannot verify apex domains that use `A`/`AAAA` records. Rejected.
- **Hardcoding a single external reverse proxy (e.g. Caddy) or hardcoding only
  built-in ACME:** locks operators into one ingress topology. Separating
  `LAUNCHPAD_ROUTER_TLS_MODE` from `CertificateProvider` matches Launchpad's
  existing `BlobStore` and `RuntimeAdapterRegistry` adapter pattern.
- **Wildcard domains and DNS-01 ACME:** requires per-provider DNS API
  credentials and secret management; deferred to a future decision record.
