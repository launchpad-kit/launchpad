import { hostnameSchema, type DeploymentRecord } from "../protocol";
import type { RouterStore } from "../store";
import type { DeploymentHostnameMatcher } from "./deployment-template";
import { forwardableRequestHeaders } from "./headers";
import { text } from "./http";
import { matchDeploymentRoute, type RuntimeAdapterRegistry } from "./runtime-adapter";
import { UpstreamError, type Upstream } from "./upstream";

const LEGACY_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const HOST = /^([a-z0-9.-]+)(?::([1-9][0-9]{0,4}))?$/;

// The single raw Host header, lowercased with its port removed. Anything unusual is "not a host we
// serve" and gets the same fixed 404 as an unknown one: duplicate or missing Host (a comma or
// whitespace), IPv6 or bracketed hosts, userinfo, percent-encoding or non-ASCII, a bad port, a
// trailing dot, or anything that is not a canonical hostname.
export function canonicalHost(request: Request): string | null {
    const raw = request.headers.get("host");
    // The pattern below also rejects whitespace and commas (a duplicate or list-valued Host).
    if (raw === null) return null;
    const match = HOST.exec(raw.toLowerCase());
    if (!match) return null;
    if (match[2] !== undefined) {
        const port = Number(match[2]);
        if (port < 1 || port > 65_535) return null;
    }
    return hostnameSchema.safeParse(match[1]).success ? match[1]! : null;
}

export interface DataHandlerOptions {
    /** Pluggable runtime adapters for manifest-backed deployments (`static`, `workerd`, `container`). */
    adapters?: RuntimeAdapterRegistry;
    /** Optional legacy upstream for deployments registered without a manifest. */
    upstream?: Upstream;
    /** Optional legacy deployment hostname matcher (only used when `upstream` is provided). */
    deploymentHostname?: DeploymentHostnameMatcher;
    /** Optional ACME HTTP-01 challenge responder for `/.well-known/acme-challenge/<token>`. */
    acmeChallengeToken?: (hostname: string, token: string) => string | null;
}

const NOT_FOUND = () => text(404, "Not found\n");
const ACME_CHALLENGE_PREFIX = "/.well-known/acme-challenge/";
const ACME_TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;

/** The public data plane: a fetch-style handler over one open store. It binds nothing. */
export function createDataHandler(
    store: RouterStore,
    options: DataHandlerOptions = {},
): (request: Request) => Promise<Response> {
    return async (request) => {
        const host = canonicalHost(request);
        if (host === null) {
            if (!options.adapters && !LEGACY_METHODS.has(request.method)) {
                return text(405, "Method not allowed\n", { allow: "GET, HEAD, OPTIONS" });
            }
            return NOT_FOUND();
        }
        let url: URL;
        try {
            url = new URL(request.url);
        } catch {
            return text(400, "Bad request\n");
        }
        // The path must be origin-form, and the URL must name the same host as the Host header.
        if (!url.pathname.startsWith("/") || url.hostname.toLowerCase() !== host) {
            return text(400, "Bad request\n");
        }

        // Serve active ACME HTTP-01 challenges before route lookup so initial certificate
        // issuance succeeds even before a custom domain has an active HTTPS certificate.
        if (
            options.acmeChallengeToken &&
            (request.method === "GET" || request.method === "HEAD") &&
            url.pathname.startsWith(ACME_CHALLENGE_PREFIX)
        ) {
            const token = url.pathname.slice(ACME_CHALLENGE_PREFIX.length);
            if (ACME_TOKEN_RE.test(token)) {
                const keyAuth = options.acmeChallengeToken(host, token);
                if (keyAuth !== null) {
                    return new Response(request.method === "HEAD" ? null : keyAuth, {
                        status: 200,
                        headers: {
                            "content-type": "text/plain; charset=utf-8",
                            "cache-control": "no-store",
                        },
                    });
                }
            }
        }

        let route: ReturnType<RouterStore["readRoute"]>["route"];
        let deployment: DeploymentRecord | null = null;
        try {
            route = store.readRoute(host).route;
            if (route !== null) {
                if (route.target !== null) {
                    deployment = store.readDeploymentById(route.target.deploymentId);
                }
            } else {
                deployment = store.readDeploymentByHostname(host);
            }
        } catch {
            // Any failure to read the registry is "unavailable", never a guess or a fallback.
            return text(503, "Routing unavailable\n");
        }

        // Authoritative tombstone / missing target checks.
        if (route !== null) {
            if (route.target === null) return NOT_FOUND();
            if (!deployment || deployment.state === "tombstoned") return NOT_FOUND();
        } else if (deployment !== null) {
            if (deployment.state === "tombstoned") return NOT_FOUND();
        }

        // Manifest-backed multi-runtime dispatch (Phase 1+ authoritative path).
        if (deployment?.manifest && options.adapters) {
            try {
                const matched = await matchDeploymentRoute(
                    deployment.manifest,
                    url.pathname,
                    options.adapters,
                    request.signal,
                );
                if (!matched) return NOT_FOUND();
                return await matched.adapter.handle(matched.target, request, {
                    deploymentId: deployment.deploymentId,
                    hostname: host,
                    pathname: matched.pathname,
                    search: url.search,
                    unitName: matched.unitName,
                });
            } catch {
                return text(502, "Bad gateway\n");
            }
        }

        // Legacy upstream fallback for manifest-less deployments when an upstream is configured.
        let legacyTarget: string | null = null;
        if (deployment !== null) {
            legacyTarget = deployment.hostname;
        } else if (route === null && options.deploymentHostname?.test(host)) {
            legacyTarget = host;
        }
        if (legacyTarget === null || !options.upstream) {
            if (!options.adapters && !LEGACY_METHODS.has(request.method)) {
                return text(405, "Method not allowed\n", { allow: "GET, HEAD, OPTIONS" });
            }
            return NOT_FOUND();
        }

        if (!LEGACY_METHODS.has(request.method)) {
            return text(405, "Method not allowed\n", { allow: "GET, HEAD, OPTIONS" });
        }
        const length = request.headers.get("content-length");
        if (request.headers.has("transfer-encoding") || (length !== null && length !== "0")) {
            return text(400, "Bad request\n");
        }
        try {
            return await options.upstream({
                method: request.method as "GET" | "HEAD" | "OPTIONS",
                path: `${url.pathname}${url.search}`,
                headers: forwardableRequestHeaders(request.headers),
                hostname: legacyTarget,
                signal: request.signal,
            });
        } catch (error) {
            if (error instanceof UpstreamError && error.failure === "timeout") {
                return text(504, "Gateway timeout\n");
            }
            return text(502, "Bad gateway\n");
        }
    };
}
