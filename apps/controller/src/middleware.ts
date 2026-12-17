import type { StartMiddleware } from "@solidjs/vite-plugin";
import { admit, refusal } from "./server/admission";
import { framingProblem, framingResponse } from "./server/body-framing";
import { resolveClientIp, withClientIp } from "./server/client-ip";
import { MAX_BODY_BYTES } from "./server/limits";
import { getRuntime, getSchemaGate } from "./server/runtime";

const SECURITY_HEADERS: Record<string, string> = {
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "content-security-policy": "frame-ancestors 'none'",
    "permissions-policy": "camera=(), microphone=(), geolocation=()",
};

function isNoStorePath(pathname: string): boolean {
    return (
        pathname === "/" ||
        pathname.startsWith("/api/") ||
        pathname === "/api" ||
        pathname.startsWith("/orgs/") ||
        pathname === "/orgs" ||
        pathname.startsWith("/operator") ||
        pathname.startsWith("/_serverFn/") ||
        pathname === "/_serverFn"
    );
}

function applyHeaders(
    response: Response,
    pathname: string,
    override?: { status?: number; headers?: Headers },
): Response {
    const headers = new Headers(response.headers);
    if (override?.headers) {
        override.headers.forEach((value, key) => {
            if (!headers.has(key)) headers.set(key, value);
        });
    }
    for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
        if (!headers.has(key)) headers.set(key, value);
    }
    if (isNoStorePath(pathname) && !headers.has("cache-control")) {
        headers.set("cache-control", "no-store");
    }
    return new Response(response.body, {
        status: override?.status ?? response.status,
        statusText: response.statusText,
        headers,
    });
}

function extractSocketIp(nativeEvent: unknown): string | null {
    if (!nativeEvent || typeof nativeEvent !== "object") return null;
    if ("socketIp" in nativeEvent && typeof nativeEvent.socketIp === "string") {
        return nativeEvent.socketIp;
    }
    if (
        "socket" in nativeEvent &&
        nativeEvent.socket &&
        typeof nativeEvent.socket === "object" &&
        "remoteAddress" in nativeEvent.socket &&
        typeof nativeEvent.socket.remoteAddress === "string"
    ) {
        return nativeEvent.socket.remoteAddress;
    }
    return null;
}

const middleware: StartMiddleware = async (event, next) => {
    const url = new URL(event.request.url);
    const pathname = url.pathname;

    // Server functions take small JSON bodies; bound them like the API does.
    if (pathname.startsWith("/_serverFn/") || pathname === "/_serverFn") {
        const problem = framingProblem(event.request, MAX_BODY_BYTES);
        if (problem) {
            return applyHeaders(framingResponse(problem), pathname);
        }
    }

    // Mount the Elysia API at /api/* with schema-gate admission and client-IP resolution.
    if (pathname.startsWith("/api/") || pathname === "/api") {
        const admission = await admit(event.request, {
            gate: getSchemaGate(),
            runtime: getRuntime,
        });
        if (!admission.ok) {
            return applyHeaders(refusal(admission.failure), pathname);
        }
        const { runtime } = admission;
        const clientIp = resolveClientIp({
            forwardedFor: event.request.headers.get("x-forwarded-for"),
            socketIp: extractSocketIp((event as { nativeEvent?: unknown }).nativeEvent),
            trustedProxy: runtime.config.trustedProxy,
        });
        if (!clientIp) {
            return applyHeaders(
                Response.json(
                    { code: "client-address-unavailable", status: 400, title: "Bad Request" },
                    { status: 400 },
                ),
                pathname,
            );
        }
        const response = await runtime.api.fetch(withClientIp(event.request, clientIp));
        return applyHeaders(response, pathname);
    }

    const response = await next();
    const isServerFn = pathname.startsWith("/_serverFn/") || pathname === "/_serverFn";
    const statusOverride =
        isServerFn && event.response.status && event.response.status !== 200
            ? { status: event.response.status, headers: event.response.headers }
            : undefined;
    return applyHeaders(response, pathname, statusOverride);
};

export default [middleware] satisfies StartMiddleware[];
