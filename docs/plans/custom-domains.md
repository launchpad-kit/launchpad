# Custom domains (apex & subdomains) with DNS TXT verification and pluggable TLS

## Assessment

- **Kind:** Large — spans `packages/database`, `packages/contracts`, `packages/services`, `packages/alias-router`, `apps/router`, `apps/worker`, `apps/controller`, `packages/sdk`, `apps/cli`, `apps/mcp`, and operational docs.
- **Risk tier:** High — touches schema/migrations, persistent routing reservations, router TLS/SNI and data-plane dispatch, secret/key handling, and domain-isolation security boundaries (`docs/risk-overrides.md`).
- **Four questions:**
    1. _How much changes:_ New `custom_domain` schema and service layer, router SQLite v3 admission & reservation release, pluggable TLS termination (`internal` dynamic SNI + `external` ask endpoint) and `CertificateProvider` (`acme`, `webhook`, `none`), worker promotion integration, HTTP/CLI/SDK/MCP/UI clients, and docs.
    2. _How much is unknown:_ Dynamic SNI hot-reload behavior in Bun 1.4.5 (`Bun.serve` vs `node:https`), ACME HTTP-01 edge cases, and encrypted cert store lifecycle. Resolved first in Slice 0.
    3. _How hard it is to undo:_ Forward-only Postgres migrations require matched backup restore; feature-gated behind `LAUNCHPAD_CUSTOM_DOMAINS=off` and `LAUNCHPAD_ROUTER_TLS_MODE=external` (default) so code changes can be disabled safely before live use.
    4. _People and time:_ Solo or small team; multi-slice delivery with independent High-risk review before merge.
- **Execution shape:** Solo for Spike 0 and core contract/schema slices; bounded parallel slices allowed for independent clients (SDK/CLI/MCP/UI) once HTTP contracts are frozen. Independent review required before merge.
- **Checks:** Targeted tests per slice + full `omni run check test build` locally at integration.
- **What would move the work up / widen scope:** Wildcard custom domains (`*.customer.com`), DNS-01 ACME provider integrations, or multi-node router certificate synchronization require a new design and decision record.

## Goal and Definition of Done

Allow an organization to attach an external custom domain — either an **apex domain** (`customer.com`) or a **subdomain** (`app.customer.com`) — to an app, prove ownership via DNS TXT, obtain and renew HTTPS certificates via a pluggable TLS layer in `apps/router` (supporting built-in ACME HTTP-01 internal TLS termination as well as external reverse-proxy or webhook-driven provisioning), promote and roll back deployments with the same generation-checked pinning guarantees as aliases, and withdraw the domain so it can later be re-attached after fresh DNS verification.

### Worked example (acceptance fixture)

Must pass end-to-end against a local mock DNS resolver and a local ACME test server (e.g. Pebble or in-process RFC 8555 server):

- **Happy path:**
    1. Org A attaches `app.customer.com` (subdomain) and `customer.com` (apex) to app `web`.
    2. API returns DNS TXT challenges (`_launchpad.app.customer.com`, `_launchpad.customer.com`) plus routing guidance (`CNAME` for subdomain; `A`/`AAAA` or `ALIAS` for apex).
    3. Mock DNS serves the TXT records; verification transitions both to `verified`.
    4. Org A promotes succeeded deployment `D1` to `app.customer.com`.
    5. Worker dispatches the generation-checked route to `apps/router`; `apps/router` obtains a cert via the configured `CertificateProvider` (`acme` HTTP-01 on HTTP listener), persists it encrypted, loads it into SNI, and serves `https://app.customer.com/` with valid TLS and `X-Launchpad-Deployment: <D1>`.
    6. `D1` is pinned and cannot be deleted.
- **Complexities:**
    - Promoting `D2` switches traffic atomically without re-issuing the certificate.
    - Certificate nears expiry and auto-renews without dropping in-flight connections.
    - Withdrawing `app.customer.com` (`DELETE`) writes a tombstone route (`404`), stops serving its TLS cert, unpins `D2`, and releases the active hostname claim.
    - Org B later attaches `app.customer.com`, receives a **new** TXT token, verifies DNS, and promotes `D3`.
    - In `external` TLS mode, `/_tls/ask?domain=app.customer.com` returns `200` only when verified/active and `404` when unverified, unknown, or withdrawn.
- **Edge cases:**
    - Rejects wildcards (`*.customer.com`), IP literals, non-public/invalid TLDs, `LAUNCHPAD_APPS_DOMAIN` and its subdomains, and any domain sharing the registrable domain of `LAUNCHPAD_BASE_URL` (`assertSeparateDomains`).
    - Concurrent unverified claims for the same hostname by two orgs: only the org whose TXT token verifies wins activation; active claims reject duplicates with `409`.
    - ACME rate-limit or HTTP-01 failure never corrupts route state or exposes private keys; lost router control replies enter `reconciliation-needed` and retain pins.
    - App shutdown (`DELETE /apps/{appId}`) withdraws all attached custom domains before deleting deployments.

## Scope

- **In scope:** External apex domains and subdomains, DNS TXT ownership verification, CNAME and A/AAAA onboarding guidance, pluggable TLS termination (`internal` dynamic SNI, `external` proxy + `/_tls/ask`), pluggable `CertificateProvider` (`acme` HTTP-01, `webhook`, `none`), generation-checked promotion/withdrawal/pinning/reconciliation, reclamation after withdrawal with fresh TXT verification, feature gate (`LAUNCHPAD_CUSTOM_DOMAINS=off`), API/OpenAPI, SDK, CLI, MCP, Dashboard UI, and docs.
- **Out of scope:** Wildcard custom domains, DNS-01 ACME / DNS-provider API credentials, multi-node/replicated router cert synchronization, BYO manual PEM upload API.

## Assumptions and Open Questions

- **Settled decisions** (recorded in `docs/decisions/custom-domains-and-tls.md`):
    1. Support both apex domains and subdomains.
    2. Support pluggable TLS termination (`internal` in `apps/router` with pluggable `CertificateProvider`: `acme`, `webhook`, `none`; plus `external` proxy mode with `/_tls/ask`).
    3. Require DNS TXT ownership verification (`_launchpad.<hostname>`) before routing admission.
    4. Allow re-attachment of withdrawn external domains after fresh ownership verification.
- **Assumptions:**
    - Reuse existing `app:alias:manage` and `app:promote` permissions/API-key scopes (can be split to `app:domain:manage` before Slice 4 if desired).
    - Encrypted cert/key storage in `apps/router` reuses the AES-256-GCM envelope pattern from `packages/services/src/secrets.ts`, keyed by an operator-supplied `0600` key file.
- **Open question (resolved in Slice 0):** Tested on Bun 1.4.5:
    - `Bun.serve({ tls: [...] })` supports multi-SNI at startup, **but `server.reload({ tls })` ignores TLS updates** (continued serving the initial cert and rejected/mismatched newly added hosts).
    - `node:https` without a default cert fails with `TLSV1_ALERT_INTERNAL_ERROR`.
    - **`node:https` with a default/fallback cert + `SNICallback` (`tls.createSecureContext`)** supports live add, rotate, and remove (clean handshake rejection for removed hosts) while in-flight requests complete uninterrupted. **Selected for `LAUNCHPAD_ROUTER_TLS_MODE=internal`.**

## Impact

- `packages/database`: forward-only migration evolving `app_alias`, `hostname_reservation` triggers, and adding `custom_domain_verification` (or verification/TLS columns on `app_alias`) so custom domains reuse `promotion_operation`, `isDeploymentPinned`, and `app-shutdown` directly while preserving permanent tombstones for generated `deployment` and `alias` hostnames.
- `packages/contracts`: zod schemas for custom domain lifecycle, verification, promotion, and TLS status.
- `packages/services`: `custom-domains.ts`, `dns-verify.ts`, `aliases.ts`, `promotions.ts` (enforce `verification_state = 'verified'` before promoting custom aliases), `app-shutdown.ts` (withdraw `unbound` and pending `kind = 'custom'` aliases on app deletion), `app-routing-config.ts`, `controller-config.ts`.
- `packages/alias-router`: `protocol.ts`, `schema.ts` (v3), `store.ts`, `control-client.ts`, `host/data.ts` (HTTP-01 challenge route + `/_tls/ask` internal endpoint), `host/config.ts`.
- `apps/router`: `serve.ts`, dynamic SNI TLS host, encrypted cert store, `CertificateProvider` registry (`acme`, `webhook`, `none`), renewal scheduler.
- `apps/worker`: promotion runner integration for custom domains.
- `apps/controller`, `packages/sdk`, `apps/cli`, `apps/mcp`, `docs/deployments.md`, `docs/install.md`, `docs/patterns/README.md`, `docker-compose.yaml`.

## Approach

1. **Evolve `app_alias` cleanly via forward-only migration:**
    - Add `kind text NOT NULL DEFAULT 'generated' CHECK (kind IN ('generated', 'custom'))` to `app_alias` (with `slug` required for `'generated'` and nullable for `'custom'`), plus verification/TLS state (`verification_state`, `verification_token`, `verified_at`, `tls_status`).
    - Replace the blanket `UNIQUE (hostname)` on `app_alias` with split uniqueness:
        - Generated `deployment` and `alias` (`kind = 'generated'`) rows keep permanent tombstones in `hostname_reservation` unchanged.
        - External custom domains (`kind = 'custom'`) use a partial unique index restricted to verified active rows (`UNIQUE (hostname) WHERE kind = 'custom' AND verification_state = 'verified' AND state <> 'withdrawn'`) plus per-app active uniqueness (`UNIQUE (app_id, hostname) WHERE kind = 'custom' AND state <> 'withdrawn'`). Pending unverified claims do not block competing organizations; DNS TXT verification atomically transitions the winning claim to `verified` (competing claims receive `409`).
        - Reclaimed hostnames initialize the new `app_alias` row's generation floor from the highest prior `reserved_generation` recorded for that hostname (serialized per hostname on activation), so the new owner's first promotion starts at `floor + 1` and strictly exceeds the previous withdrawal generation. In router SQLite (`SCHEMA_VERSION = 3`), ownership transfer of a `custom_domain` reservation to a new `alias_id` is permitted only when the current route is withdrawn (`target_deployment_id IS NULL`) and the incoming generation strictly exceeds the stored withdrawal generation, preserving stale-write fencing against prior owners.
2. **Single promotion, pinning, and shutdown engine:** Because custom domains are `app_alias` rows with `kind = 'custom'`, they share `promotion_operation`, `isDeploymentPinned`, `app-shutdown`, and reconciliation. Update `app-shutdown` so `DELETE /apps/{appId}` also withdraws `unbound` (and pending) `kind = 'custom'` aliases to release their hostname claim, while generated aliases keep their existing skip behavior and permanent reservations. Promotion refuses any `kind = 'custom'` alias whose `verification_state <> 'verified'`.
3. **Pluggable TLS layer in `apps/router`:** Separate TLS termination (`internal` vs `external`) from certificate provisioning (`CertificateProvider`: `acme`, `webhook`, `none`). Keep HTTP-01 challenge handling and `/_tls/ask` strictly bound to verified active domains.

## Steps

| Slice         | Purpose                                                                                                                                                                                                                                                                                                                                                                                                         | Depends on       | Check                                                                                                                                                                                            | Undo                                                         |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| **0 (Spike)** | Verify Bun 1.4.5 dynamic SNI hot-reload (`Bun.serve` vs `node:https`) + HTTP-01 listener behavior                                                                                                                                                                                                                                                                                                               | None             | Automated test proves add/rotate/remove SNI certs without dropping in-flight connections                                                                                                         | Delete temporary spike script                                |
| **1**         | Contracts, forward-only DB migration evolving `app_alias` + reservation triggers (`kind = 'custom'`, verification/TLS fields, verified-active partial uniqueness, hostname generation floor), hostname validation (`tldts` + `assertSeparateDomains`), DNS TXT verifier, promotion verification guard, `app-shutdown` withdrawal of unbound/pending custom aliases, feature gate `LAUNCHPAD_CUSTOM_DOMAINS=off` | Slice 0          | Service + DB tests (happy path, concurrent unverified claims race, apex & subdomain, reclamation generation floor, generated-tombstone preservation, shutdown of bound & unbound custom aliases) | Feature gate off; DB rollback via matched backup restore     |
| **2**         | `packages/alias-router` schema v3 (`kind = 'custom_domain'`), verified admission, withdrawn custom-domain ownership transfer at strictly higher generation, and worker promotion runner wiring                                                                                                                                                                                                                  | Slice 1          | Router store + worker loopback promotion tests (bind, promote, withdraw, stale prior-owner write rejected, reclaim + successful first promotion by new owner at `floor + 1`, reconciliation)     | Revert router/worker before v3 state files are deployed      |
| **3**         | Pluggable TLS in `apps/router`: `internal` SNI host + encrypted cert store, `external` `/_tls/ask` endpoint, `CertificateProvider` (`acme` HTTP-01, `webhook`, `none`), renewal loop                                                                                                                                                                                                                            | Slice 0, Slice 2 | End-to-end TLS tests against local ACME server + mock webhook + `/_tls/ask` tests                                                                                                                | Set `LAUNCHPAD_ROUTER_TLS_MODE=external` and provider `none` |
| **4**         | Controller HTTP API + OpenAPI, SDK, CLI, MCP, and Dashboard UI (onboarding DNS TXT + CNAME/A instructions, verification trigger, TLS status)                                                                                                                                                                                                                                                                    | Slice 1, Slice 2 | API, SDK, CLI, MCP, and UI tests                                                                                                                                                                 | Feature gate `LAUNCHPAD_CUSTOM_DOMAINS=off`                  |
| **5**         | Docs (`deployments.md`, `install.md`, `patterns/README.md`, `docker-compose.yaml`) + independent High-risk review (`security-review` + `code-review`)                                                                                                                                                                                                                                                           | Slices 1–4       | Full `omni run check test build` locally + review sign-off                                                                                                                                       | Revert docs / keep feature gate off                          |

## Risks and Guards

- **Subdomain/apex takeover or squatting:** Guarded by fresh DNS TXT verification per claim before routing admission and releasing uniqueness only after confirmed withdrawal.
- **Management-origin cookie/site isolation:** Guarded by `assertSeparateDomains` (`tldts` with `allowPrivateDomains: true`) rejecting management registrable domain and `LAUNCHPAD_APPS_DOMAIN`.
- **ACME private key leak or rate-limit lockout:** Guarded by encrypted key persistence (`0600`), staging ACME URL in dev/tests, exponential backoff, and strict verified-host challenge allowlisting.
- **Dynamic SNI instability on Bun:** Tested first in Slice 0 before writing any production code.

## Status

- **Slice 0 (Spike):** Done — verified on Bun 1.4.5 that `node:https` with a default cert + `SNICallback` (`tls.createSecureContext`) handles live SNI add/rotate/remove with zero dropped in-flight requests, whereas `Bun.serve` `reload({ tls })` does not reload TLS certificates.
- **Slices 1–5:** Ready to start (Slice 1 next).
