import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import type { WorkerRuntimeManager } from "./runtime";
import type { WorkerStore } from "./store";

const WORKER_ID = /^[a-z0-9][a-z0-9-]{0,127}$/;
const COMPAT_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export interface WorkerdHostServerOptions {
    store: WorkerStore;
    runtime: WorkerRuntimeManager;
    tokenFile?: string;
    fetch?: typeof globalThis.fetch;
}

function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
    });
}

function verifyBearer(request: Request, tokenFile?: string): boolean {
    if (!tokenFile) return true;
    const expected = readFileSync(tokenFile, "utf8").trim();
    if (!expected) return false;
    const header = request.headers.get("authorization") ?? "";
    if (!header.startsWith("Bearer ")) return false;
    const supplied = header.slice("Bearer ".length).trim();
    const a = Buffer.from(expected, "utf8");
    const b = Buffer.from(supplied, "utf8");
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
}

function wrapBodyRelease(body: ReadableStream<Uint8Array> | null, release: () => void) {
    if (!body) {
        release();
        return null;
    }
    const reader = body.getReader();
    return new ReadableStream<Uint8Array>({
        async pull(controller) {
            try {
                const { done, value } = await reader.read();
                if (done) {
                    release();
                    controller.close();
                } else {
                    controller.enqueue(value);
                }
            } catch (error) {
                release();
                controller.error(error);
            }
        },
        async cancel(reason) {
            try {
                await reader.cancel(reason);
            } finally {
                release();
            }
        },
    });
}

export function createControlHandler(options: WorkerdHostServerOptions) {
    return async (request: Request): Promise<Response> => {
        const url = new URL(request.url);
        if (request.method === "GET" && url.pathname === "/healthz") {
            return json({ status: "ok" });
        }
        if (!verifyBearer(request, options.tokenFile)) {
            return json({ error: "unauthorized" }, 401);
        }
        const match = /^\/v1\/workers\/([^/]+)$/.exec(url.pathname);
        if (!match) {
            return json({ error: "not-found" }, 404);
        }
        const workerId = decodeURIComponent(match[1]!);
        if (!WORKER_ID.test(workerId)) {
            return json({ error: "invalid-worker-id" }, 400);
        }

        if (request.method === "GET") {
            const record = options.store.get(workerId);
            if (!record) return json({ error: "not-found" }, 404);
            return json({
                workerId: record.workerId,
                bundleKey: record.bundleKey,
                compatibilityDate: record.compatibilityDate,
                entrypoint: record.entrypoint,
                updatedAt: record.updatedAt,
            });
        }

        if (request.method === "PUT") {
            let body: unknown;
            try {
                body = await request.json();
            } catch {
                return json({ error: "invalid-json" }, 400);
            }
            if (!body || typeof body !== "object" || Array.isArray(body)) {
                return json({ error: "invalid-body" }, 400);
            }
            const raw = body as Record<string, unknown>;
            const bundleKey = typeof raw.bundleKey === "string" ? raw.bundleKey.trim() : "";
            const entrypoint = typeof raw.entrypoint === "string" ? raw.entrypoint.trim() : "";
            const compatibilityDate =
                typeof raw.compatibilityDate === "string" ? raw.compatibilityDate.trim() : "";
            if (
                !bundleKey ||
                bundleKey.includes("\0") ||
                bundleKey.includes("..") ||
                bundleKey.startsWith("/")
            ) {
                return json({ error: "invalid-bundle-key" }, 400);
            }
            if (
                !entrypoint ||
                entrypoint.length > 128 ||
                entrypoint.includes("\0") ||
                entrypoint.includes("..")
            ) {
                return json({ error: "invalid-entrypoint" }, 400);
            }
            if (!COMPAT_DATE.test(compatibilityDate)) {
                return json({ error: "invalid-compatibility-date" }, 400);
            }
            const env = Object.create(null) as Record<string, string>;
            if (raw.env !== undefined) {
                if (!raw.env || typeof raw.env !== "object" || Array.isArray(raw.env)) {
                    return json({ error: "invalid-env" }, 400);
                }
                for (const [k, v] of Object.entries(raw.env as Record<string, unknown>)) {
                    if (!ENV_NAME.test(k) || typeof v !== "string" || v.includes("\0")) {
                        return json({ error: "invalid-env-entry" }, 400);
                    }
                    env[k] = v;
                }
            }

            const saved = await options.runtime.withWorkerLock(workerId, async ({ stop }) => {
                await stop();
                return options.store.put({
                    workerId,
                    bundleKey,
                    compatibilityDate,
                    entrypoint,
                    env,
                });
            });
            return json({
                workerId: saved.workerId,
                bundleKey: saved.bundleKey,
                compatibilityDate: saved.compatibilityDate,
                entrypoint: saved.entrypoint,
                updatedAt: saved.updatedAt,
            });
        }

        if (request.method === "DELETE") {
            const removed = await options.runtime.withWorkerLock(workerId, async ({ stop }) => {
                await stop();
                return options.store.delete(workerId);
            });
            return removed
                ? new Response(null, { status: 204 })
                : json({ error: "not-found" }, 404);
        }

        return json({ error: "method-not-allowed" }, 405);
    };
}

export function createDataHandler(options: WorkerdHostServerOptions) {
    const send = options.fetch ?? globalThis.fetch;

    return async (request: Request): Promise<Response> => {
        const workerId = request.headers.get("x-launchpad-worker-id")?.trim() ?? "";
        if (!WORKER_ID.test(workerId)) {
            return new Response("Not found\n", { status: 404 });
        }
        const record = options.store.get(workerId);
        if (!record) {
            return new Response("Not found\n", { status: 404 });
        }
        let origin: string;
        let release: () => void;
        try {
            ({ origin, release } = await options.runtime.acquire(record, request.signal));
        } catch {
            return new Response("Bad gateway\n", { status: 502 });
        }
        const incoming = new URL(request.url);
        const upstreamUrl = new URL(origin);
        upstreamUrl.pathname = incoming.pathname;
        upstreamUrl.search = incoming.search;
        const headers = new Headers(request.headers);
        const forwardedHost = headers.get("x-forwarded-host")?.trim();
        if (forwardedHost && !/[\r\n\s,/@]/.test(forwardedHost)) {
            headers.set("host", forwardedHost);
        }
        try {
            const upstream = await send(upstreamUrl, {
                method: request.method,
                headers,
                body:
                    request.method === "GET" || request.method === "HEAD"
                        ? undefined
                        : request.body,
                redirect: "manual",
                decompress: false,
                signal: request.signal,
            } as RequestInit);
            const wrappedBody = wrapBodyRelease(upstream.body, release);
            return new Response(wrappedBody, {
                status: upstream.status,
                statusText: upstream.statusText,
                headers: upstream.headers,
            });
        } catch {
            release();
            return new Response("Bad gateway\n", { status: 502 });
        }
    };
}
