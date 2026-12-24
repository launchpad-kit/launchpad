import { admittedHostname, hostnameSchema, type RouterStore } from "@launchpad-kit/alias-router";

const PLAIN_HEADERS = {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
};

/**
 * External TLS ask endpoint (e.g. Caddy `on_demand_tls.ask`, Envoy/Traefik equivalents).
 * Responds `200 OK` ONLY for active verified custom domains or admitted app-domain hostnames,
 * and `404 Not Found` for everything else. Fail-closed (`503`) on store errors.
 */
export function createTlsAskHandler(
    store: RouterStore,
    appsDomain: string,
): (request: Request) => Response {
    return (request: Request): Response => {
        if (request.method !== "GET" && request.method !== "HEAD") {
            return new Response("Method not allowed\n", {
                status: 405,
                headers: { ...PLAIN_HEADERS, allow: "GET, HEAD" },
            });
        }
        let url: URL;
        try {
            url = new URL(request.url);
        } catch {
            return new Response("Bad request\n", { status: 400, headers: PLAIN_HEADERS });
        }
        if (url.pathname !== "/_tls/ask") {
            return new Response("Not found\n", { status: 404, headers: PLAIN_HEADERS });
        }
        const rawDomain = url.searchParams.get("domain")?.trim().toLowerCase() ?? "";
        const parsed = hostnameSchema.safeParse(rawDomain);
        if (!parsed.success) {
            return new Response("Not found\n", { status: 404, headers: PLAIN_HEADERS });
        }
        const domain = parsed.data;
        try {
            const allowed =
                admittedHostname(domain, appsDomain) || store.isActiveCustomDomain(domain);
            if (!allowed) {
                return new Response("Not found\n", { status: 404, headers: PLAIN_HEADERS });
            }
            return new Response(request.method === "HEAD" ? null : "ok\n", {
                status: 200,
                headers: PLAIN_HEADERS,
            });
        } catch {
            return new Response("Unavailable\n", { status: 503, headers: PLAIN_HEADERS });
        }
    };
}
