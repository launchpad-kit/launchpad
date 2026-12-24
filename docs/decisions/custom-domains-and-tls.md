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
   enforce active uniqueness (`UNIQUE (hostname) WHERE kind = 'custom' AND
   state <> 'withdrawn'`) and may be reclaimed after confirmed withdrawal with
   fresh DNS TXT verification. In router SQLite (`SCHEMA_VERSION = 3`),
   custom-domain reservations are released only after a confirmed tombstone
   withdrawal.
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
