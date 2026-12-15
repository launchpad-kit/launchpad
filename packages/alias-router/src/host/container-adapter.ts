import type { ContainerUnitTarget } from "@launchpad-kit/contracts";
import { connectionNames, isResponseHeaderForwarded } from "./headers";
import { text } from "./http";
import type { RuntimeAdapter } from "./runtime-adapter";

export type ContainerEngineState = "running" | "stopped" | "missing";

export interface ContainerLifecycleClient {
    inspectState(containerName: string, signal?: AbortSignal): Promise<ContainerEngineState>;
    start(containerName: string, signal?: AbortSignal): Promise<void>;
    stop(containerName: string, signal?: AbortSignal): Promise<void>;
}

export interface DockerEngineLifecycleOptions {
    /** Unix socket path (e.g. `/var/run/docker.sock` or Podman socket). */
    socketPath?: string;
    /** HTTP(S) base URL when not using a Unix socket. */
    baseUrl?: URL;
    /** Injectable fetch for deterministic testing. */
    fetch?: typeof globalThis.fetch;
}

/**
 * Direct Docker/Podman Engine HTTP API lifecycle client (no Docker CLI binary required).
 */
export function createDockerEngineLifecycleClient(
    options: DockerEngineLifecycleOptions,
): ContainerLifecycleClient {
    const send = options.fetch ?? globalThis.fetch;
    const base = options.baseUrl ?? new URL("http://localhost");

    function engineFetch(pathname: string, init: RequestInit): Promise<Response> {
        const url = new URL(base.toString());
        const [pathPart, queryPart] = pathname.split("?");
        url.pathname = `/v1.45${pathPart}`;
        url.search = queryPart ? `?${queryPart}` : "";
        const opts: RequestInit & { unix?: string } = { ...init };
        if (options.socketPath) opts.unix = options.socketPath;
        return send(url, opts);
    }

    return {
        async inspectState(containerName, signal) {
            const res = await engineFetch(`/containers/${encodeURIComponent(containerName)}/json`, {
                method: "GET",
                signal,
            });
            if (res.status === 404) return "missing";
            if (!res.ok) throw new Error(`Container inspect failed (${res.status}).`);
            const data = (await res.json()) as { State?: { Running?: boolean } };
            return data.State?.Running ? "running" : "stopped";
        },

        async start(containerName, signal) {
            const res = await engineFetch(
                `/containers/${encodeURIComponent(containerName)}/start`,
                { method: "POST", signal },
            );
            // 204 = started, 304 = already running.
            if (res.status === 204 || res.status === 304) return;
            throw new Error(`Container start failed (${res.status}).`);
        },

        async stop(containerName, signal) {
            const res = await engineFetch(
                `/containers/${encodeURIComponent(containerName)}/stop?t=10`,
                { method: "POST", signal },
            );
            // 204 = stopped, 304 = already stopped, 404 = already removed.
            if (res.status === 204 || res.status === 304 || res.status === 404) return;
            throw new Error(`Container stop failed (${res.status}).`);
        },
    };
}

export interface ContainerRuntimeAdapterOptions {
    lifecycle: ContainerLifecycleClient;
    /** Resolves a container unit target to its private network origin (default: `http://<containerName>:<port>`). */
    resolveOrigin?: (target: ContainerUnitTarget) => URL;
    maxBodyBytes?: number;
    timeoutMs?: number;
    wakeTimeoutMs?: number;
    wakePollIntervalMs?: number;
    fetch?: typeof globalThis.fetch;
    now?: () => number;
}

export interface ContainerRuntimeAdapter extends RuntimeAdapter<ContainerUnitTarget> {
    /** Reconciles persisted zero-scale container targets at startup so running containers are tracked for reaping. */
    reconcileTargets(targets: readonly ContainerUnitTarget[], signal?: AbortSignal): Promise<void>;
    /** Stops idle scale-to-zero containers with zero active in-flight requests. Returns stopped container names. */
    reapIdle(signal?: AbortSignal): Promise<string[]>;
}

const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_WAKE_TIMEOUT_MS = 15_000;
const DEFAULT_WAKE_POLL_MS = 100;
const ALLOWED_METHODS = new Set(["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"]);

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

function wrapBodyWithRelease(
    body: ReadableStream<Uint8Array>,
    onSettled: () => void,
): ReadableStream<Uint8Array> {
    let released = false;
    const releaseOnce = () => {
        if (released) return;
        released = true;
        onSettled();
    };
    const reader = body.getReader();
    return new ReadableStream<Uint8Array>({
        async pull(controller) {
            try {
                const next = await reader.read();
                if (next.done) {
                    controller.close();
                    releaseOnce();
                    return;
                }
                controller.enqueue(next.value);
            } catch (error) {
                releaseOnce();
                controller.error(error);
            }
        },
        async cancel(reason) {
            try {
                await reader.cancel(reason);
            } finally {
                releaseOnce();
            }
        },
    });
}

interface TrackedContainer {
    target: ContainerUnitTarget;
    activeRequests: number;
    lastActiveAt: number;
    running: boolean;
    generation: number;
}

/**
 * RuntimeAdapter for `container` units with single-flight wake-on-request,
 * serialized stop/wake transitions, and stream-aware scale-to-zero idle reaping.
 */
export function createContainerRuntimeAdapter(
    options: ContainerRuntimeAdapterOptions,
): ContainerRuntimeAdapter {
    const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const wakeTimeoutMs = options.wakeTimeoutMs ?? DEFAULT_WAKE_TIMEOUT_MS;
    const wakePollMs = options.wakePollIntervalMs ?? DEFAULT_WAKE_POLL_MS;
    const send = options.fetch ?? globalThis.fetch;
    const clock = options.now ?? (() => Date.now());
    const resolveOrigin =
        options.resolveOrigin ??
        ((target: ContainerUnitTarget) => new URL(`http://${target.containerName}:${target.port}`));

    const tracked = new Map<string, TrackedContainer>();
    const waking = new Map<string, Promise<void>>();
    const stopping = new Map<string, Promise<void>>();
    let reaping = false;

    function track(target: ContainerUnitTarget): TrackedContainer {
        let entry = tracked.get(target.containerName);
        if (!entry) {
            entry = {
                target,
                activeRequests: 0,
                lastActiveAt: clock(),
                running: false,
                generation: 0,
            };
            tracked.set(target.containerName, entry);
        } else {
            entry.target = target;
        }
        return entry;
    }

    async function waitForReady(target: ContainerUnitTarget, signal: AbortSignal): Promise<void> {
        const probeUrl = new URL(resolveOrigin(target).toString());
        probeUrl.pathname = target.healthPath;
        const deadline = clock() + wakeTimeoutMs;
        while (clock() < deadline) {
            signal.throwIfAborted();
            try {
                const res = await send(probeUrl, {
                    method: "GET",
                    redirect: "manual",
                    signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
                });
                // Any HTTP response < 500 proves the container listener is up and accepting traffic.
                if (res.status < 500) return;
            } catch {
                // Container still booting; retry until deadline.
            }
            await new Promise((resolve) => setTimeout(resolve, wakePollMs));
        }
        throw new Error("Container readiness timed out.");
    }

    async function awaitWithCallerSignal(
        promise: Promise<void>,
        signal: AbortSignal,
    ): Promise<void> {
        if (signal.aborted) throw signal.reason ?? new Error("Aborted");
        let onAbort: (() => void) | undefined;
        try {
            await Promise.race([
                promise,
                new Promise<never>((_resolve, reject) => {
                    onAbort = () => reject(signal.reason ?? new Error("Aborted"));
                    signal.addEventListener("abort", onAbort, { once: true });
                }),
            ]);
        } finally {
            if (onAbort) signal.removeEventListener("abort", onAbort);
        }
    }

    async function ensureAwake(target: ContainerUnitTarget, signal: AbortSignal): Promise<void> {
        const entry = track(target);
        // Serialize against any in-flight stop before checking `running` or starting.
        const pendingStop = stopping.get(target.containerName);
        if (pendingStop) {
            await awaitWithCallerSignal(
                pendingStop.catch(() => undefined),
                signal,
            );
        }
        if (entry.running) return;
        let inflight = waking.get(target.containerName);
        if (!inflight) {
            inflight = (async () => {
                const wakeSignal = AbortSignal.timeout(wakeTimeoutMs);
                const state = await options.lifecycle.inspectState(
                    target.containerName,
                    wakeSignal,
                );
                if (state === "missing") {
                    throw new Error("Container does not exist.");
                }
                if (state === "stopped") {
                    await options.lifecycle.start(target.containerName, wakeSignal);
                }
                await waitForReady(target, wakeSignal);
                entry.running = true;
                entry.generation++;
                entry.lastActiveAt = clock();
            })().finally(() => {
                waking.delete(target.containerName);
            });
            waking.set(target.containerName, inflight);
        }
        await awaitWithCallerSignal(inflight, signal);
    }

    return {
        runtime: "container",

        async reconcileTargets(targets, signal) {
            for (const target of targets) {
                signal?.throwIfAborted();
                if (target.scale !== "zero") continue;
                const name = target.containerName;
                if (waking.has(name) || stopping.has(name)) continue;
                const startGen = tracked.get(name)?.generation ?? 0;
                try {
                    const state = await options.lifecycle.inspectState(name, signal);
                    if (state === "running") {
                        if (waking.has(name) || stopping.has(name)) continue;
                        const existing = tracked.get(name);
                        if (existing && existing.generation !== startGen) continue;
                        const entry = track(target);
                        entry.running = true;
                        entry.generation++;
                        entry.lastActiveAt = clock();
                    }
                } catch {
                    // Best-effort reconciliation at startup; next request or tick will retry.
                }
            }
        },

        async handle(target, request, ctx) {
            if (!ALLOWED_METHODS.has(request.method)) {
                return text(405, "Method not allowed\n", {
                    allow: "GET, HEAD, OPTIONS, POST, PUT, PATCH, DELETE",
                });
            }

            const entry = track(target);
            entry.activeRequests++;
            entry.lastActiveAt = clock();
            let handedOffToStream = false;
            const release = () => {
                entry.activeRequests = Math.max(0, entry.activeRequests - 1);
                entry.lastActiveAt = clock();
            };

            try {
                let body: Uint8Array | undefined;
                try {
                    body = await readBoundedBody(request, maxBodyBytes);
                } catch (error) {
                    if (error instanceof RequestBodyTooLarge) {
                        return text(413, "Payload too large\n");
                    }
                    return text(400, "Bad request\n");
                }
                try {
                    await ensureAwake(target, request.signal);
                } catch {
                    return text(503, "Service unavailable\n");
                }

                const compactDeploymentId = ctx.deploymentId.replaceAll("-", "");
                const reqConnection = connectionNames(
                    request.headers.get("connection") ?? undefined,
                );
                const forwardHeaders = new Headers();
                for (const [name, value] of request.headers.entries()) {
                    const lower = name.toLowerCase();
                    if (
                        lower === "host" ||
                        lower === "content-length" ||
                        !isResponseHeaderForwarded(lower, reqConnection) ||
                        lower.startsWith("proxy-") ||
                        lower.startsWith("x-launchpad-")
                    ) {
                        continue;
                    }
                    forwardHeaders.set(name, value);
                }
                forwardHeaders.set("x-forwarded-host", ctx.hostname);
                forwardHeaders.set("x-launchpad-deployment", compactDeploymentId);
                forwardHeaders.set("x-launchpad-unit", ctx.unitName);

                // Preserve container authority even if ctx.pathname starts with `//`.
                const targetUrl = new URL(resolveOrigin(target).toString());
                targetUrl.pathname = ctx.pathname;
                targetUrl.search = ctx.search;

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
                        decompress: false,
                    } as RequestInit);
                } catch {
                    entry.running = false;
                    entry.generation++;
                    if (timeout.aborted) return text(504, "Gateway timeout\n");
                    return text(502, "Bad gateway\n");
                }

                const resConnection = connectionNames(
                    upstream.headers.get("connection") ?? undefined,
                );
                const responseHeaders = new Headers();
                for (const [name, value] of upstream.headers.entries()) {
                    if (!isResponseHeaderForwarded(name, resConnection)) continue;
                    responseHeaders.append(name, value);
                }
                responseHeaders.set("x-launchpad-deployment", compactDeploymentId);
                if (!responseHeaders.has("x-content-type-options")) {
                    responseHeaders.set("x-content-type-options", "nosniff");
                }

                if (request.method === "HEAD" || !upstream.body) {
                    return new Response(null, {
                        status: upstream.status,
                        headers: responseHeaders,
                    });
                }

                handedOffToStream = true;
                return new Response(wrapBodyWithRelease(upstream.body, release), {
                    status: upstream.status,
                    headers: responseHeaders,
                });
            } finally {
                if (!handedOffToStream) release();
            }
        },

        async reapIdle(signal) {
            if (reaping) return [];
            reaping = true;
            const stopped: string[] = [];
            try {
                const now = clock();
                for (const [name, entry] of tracked.entries()) {
                    signal?.throwIfAborted();
                    if (
                        entry.target.scale !== "zero" ||
                        !entry.running ||
                        entry.activeRequests > 0 ||
                        waking.has(name) ||
                        stopping.has(name)
                    ) {
                        continue;
                    }
                    if (now - entry.lastActiveAt >= entry.target.idleTimeoutMs) {
                        const stopPromise = options.lifecycle
                            .stop(name, signal)
                            .then(() => {
                                entry.running = false;
                                entry.generation++;
                            })
                            .finally(() => {
                                stopping.delete(name);
                            });
                        stopping.set(name, stopPromise);
                        try {
                            await stopPromise;
                            stopped.push(name);
                        } catch {
                            // Stop failed: leave `entry.running` true so a later reaper tick retries.
                        }
                    }
                }
            } finally {
                reaping = false;
            }
            return stopped;
        },
    };
}
