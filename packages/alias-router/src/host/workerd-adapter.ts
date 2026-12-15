import type { WorkerdUnitTarget } from "@launchpad-kit/contracts";
import { text } from "./http";
import type { RuntimeAdapter } from "./runtime-adapter";

export interface WorkerdRuntimeAdapterOptions {
    /** Origin of the self-hosted shared `workerd` runtime service (e.g. `http://workerd:8787`). */
    origin: URL;
    /** Maximum allowed request body size in bytes (default: 10 MiB). */
    maxBodyBytes?: number;
    /** Upstream execution timeout in milliseconds (default: 30s). */
    timeoutMs?: number;
    /** Injectable fetch for deterministic testing. */
    fetch?: typeof globalThis.fetch;
}

const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const ALLOWED_METHODS = new Set(["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"]);
const HOP_BY_HOP = new Set([
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
]);

class RequestBodyTooLarge extends Error {}

async function readBoundedBody(
    request: Request,
    maxBytes: number,
): Promise<Uint8Array | undefined> {
    if (request.method === "GET" || request.method === "HEAD") return undefined;
    const declared = request.headers.get("content-length");
    if (declared !== null) {
        if (!/^[0-9]+$/.test(declared)) throw new Error("Invalid content-length");
        if (Number(declared) > maxBytes) throw new RequestBodyTooLarge();
    }
    const reader = request.body?.getReader();
    if (!reader) return undefined;
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        for (;;) {
            const next = await reader.read();
            if (next.done) break;
            total += next.value.byteLength;
            if (total > maxBytes) {
                await reader.cancel().catch(() => undefined);
                throw new RequestBodyTooLarge();
            }
            chunks.push(next.value);
        }
    } finally {
        reader.releaseLock();
    }
    if (total === 0) return undefined;
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return merged;
}

/**
 * RuntimeAdapter for `workerd` (WinterCG / V8 isolates).
 * Dispatches dynamic HTTP requests with bounded bodies and explicit timeouts to a shared
 * self-hosted `workerd` service, identifying the isolated worker via `X-Launchpad-Worker-Id`.
 */
export function createWorkerdRuntimeAdapter(
    options: WorkerdRuntimeAdapterOptions,
): RuntimeAdapter<WorkerdUnitTarget> {
    const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const send = options.fetch ?? globalThis.fetch;

    return {
        runtime: "workerd",

        async handle(target, request, ctx) {
            if (!ALLOWED_METHODS.has(request.method)) {
                return text(405, "Method not allowed\n", {
                    allow: "GET, HEAD, OPTIONS, POST, PUT, PATCH, DELETE",
                });
            }

            let body: Uint8Array | undefined;
            try {
                body = await readBoundedBody(request, maxBodyBytes);
            } catch (error) {
                if (error instanceof RequestBodyTooLarge) {
                    return text(413, "Payload too large\n");
                }
                return text(400, "Bad request\n");
            }

            const compactDeploymentId = ctx.deploymentId.replaceAll("-", "");
            const forwardHeaders = new Headers();
            for (const [name, value] of request.headers.entries()) {
                const lower = name.toLowerCase();
                if (lower === "host" || HOP_BY_HOP.has(lower)) continue;
                // Never allow callers to spoof internal worker dispatch headers.
                if (lower.startsWith("x-launchpad-")) continue;
                forwardHeaders.set(name, value);
            }
            forwardHeaders.set("x-launchpad-worker-id", target.workerId);
            forwardHeaders.set("x-launchpad-deployment", compactDeploymentId);
            forwardHeaders.set("x-launchpad-unit", ctx.unitName);
            forwardHeaders.set("x-forwarded-host", ctx.hostname);

            const targetUrl = new URL(`${ctx.pathname}${ctx.search}`, options.origin);
            const timeout = AbortSignal.timeout(timeoutMs);
            const signal = AbortSignal.any([request.signal, timeout]);

            let upstream: Response;
            try {
                upstream = await send(targetUrl, {
                    method: request.method,
                    headers: forwardHeaders,
                    body: body ? new Uint8Array(body) : undefined,
                    redirect: "manual",
                    signal,
                });
            } catch {
                if (timeout.aborted) return text(504, "Gateway timeout\n");
                return text(502, "Bad gateway\n");
            }

            const responseHeaders = new Headers();
            for (const [name, value] of upstream.headers.entries()) {
                if (HOP_BY_HOP.has(name.toLowerCase())) continue;
                responseHeaders.append(name, value);
            }
            responseHeaders.set("x-launchpad-deployment", compactDeploymentId);
            if (!responseHeaders.has("x-content-type-options")) {
                responseHeaders.set("x-content-type-options", "nosniff");
            }

            return new Response(request.method === "HEAD" ? null : upstream.body, {
                status: upstream.status,
                headers: responseHeaders,
            });
        },
    };
}
