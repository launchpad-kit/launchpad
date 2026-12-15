import { createFsBlobStore } from "@launchpad-kit/blob-store";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { initializeRouterState, openRouterState } from "../store";
import {
    createContainerRuntimeAdapter,
    createDockerEngineLifecycleClient,
    type ContainerEngineState,
    type ContainerLifecycleClient,
} from "./container-adapter";
import { createDataHandler } from "./data";
import { createStaticRuntimeAdapter, RuntimeAdapterRegistry } from "./runtime-adapter";
import { createWorkerdRuntimeAdapter } from "./workerd-adapter";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
    const dir = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), "lp-container-adapter-")),
    );
    tempDirs.push(dir);
    return dir;
}

afterEach(async () => {
    while (tempDirs.length > 0) {
        await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
    }
});

describe("ContainerRuntimeAdapter (scale-to-zero) & 3-unit hybrid worked example", () => {
    it("composes static SPA + workerd /api/* + scale-to-zero container /jobs/* with single-flight wake and safe reaping", async () => {
        const dir = await makeTempDir();
        const stateFile = path.join(dir, "routes.sqlite");
        const instanceId = crypto.randomUUID();
        const epoch = crypto.randomUUID();
        const token = "a".repeat(64);
        const appsDomain = "apps.example";

        initializeRouterState(stateFile, { instanceId, appsDomain }, { epoch, token });
        const store = openRouterState(stateFile, { instanceId, appsDomain });
        const blobStore = createFsBlobStore(path.join(dir, "blobs"));

        // Fake clock + fake container engine tracking starts/stops.
        let nowMs = 1_000_000;
        let containerState: ContainerEngineState = "stopped";
        let startCalls = 0;
        let stopCalls = 0;
        let inFlightGate: { promise: Promise<void>; resolve: () => void } | null = null;
        let onInFlightEntered: (() => void) | null = null;

        const lifecycle: ContainerLifecycleClient = {
            async inspectState() {
                return containerState;
            },
            async start() {
                startCalls++;
                await new Promise((r) => setTimeout(r, 15));
                containerState = "running";
            },
            async stop() {
                stopCalls++;
                containerState = "stopped";
            },
        };

        const containerFetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
            const url = new URL(input.toString());
            if (url.pathname === "/healthz") {
                return new Response(containerState === "running" ? "ok" : "down", {
                    status: containerState === "running" ? 200 : 503,
                });
            }
            if (inFlightGate) {
                onInFlightEntered?.();
                await inFlightGate.promise;
            }
            const body = init?.body ? await new Response(init.body).text() : "";
            return Response.json({
                runtime: "container",
                origin: url.origin,
                path: url.pathname + url.search,
                method: init?.method,
                body,
            });
        }) as typeof globalThis.fetch;

        const workerdFetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
            const url = new URL(input.toString());
            const body = init?.body ? await new Response(init.body).text() : "";
            return Response.json({ runtime: "workerd", path: url.pathname, body });
        }) as typeof globalThis.fetch;

        const containerAdapter = createContainerRuntimeAdapter({
            lifecycle,
            resolveOrigin: (t) => new URL(`http://${t.containerName}.internal:${t.port}`),
            wakePollIntervalMs: 5,
            fetch: containerFetch,
            now: () => nowMs,
        });

        const adapters = new RuntimeAdapterRegistry()
            .register(createStaticRuntimeAdapter(blobStore))
            .register(
                createWorkerdRuntimeAdapter({
                    origin: new URL("http://workerd.internal:8787"),
                    fetch: workerdFetch,
                }),
            )
            .register(containerAdapter);
        const handler = createDataHandler(store, { adapters });

        try {
            const writer = store.authenticate({ instanceId, epoch, token });
            const deploymentId = crypto.randomUUID();
            const compactId = deploymentId.replaceAll("-", "");
            const hostname = "hybrid-1234567890-deploy.apps.example";
            const aliasHost = "view-hybrid-1234567890.apps.example";

            await blobStore.put(
                "sites/1234567890/index.html",
                new TextEncoder().encode("<h1>Hybrid UI</h1>"),
            );

            // The exact 3-unit worked example from docs/plans/multi-runtime-deployments.md
            store.registerDeployment(writer, {
                deploymentId,
                hostname,
                manifest: {
                    version: 1,
                    deploymentId,
                    hostname,
                    units: {
                        ui: { runtime: "static", prefix: "sites/1234567890/", spa: true },
                        api: {
                            runtime: "workerd",
                            workerId: "lp-123456789012-api",
                            bundleKey: "workers/1234567890/api/index.js",
                            compatibilityDate: "2026-12-01",
                            entrypoint: "index.js",
                        },
                        jobs: {
                            runtime: "container",
                            containerName: "lp-c-123456789012-jobs",
                            image: `ghcr.io/example/jobs:1@sha256:${"a".repeat(64)}`,
                            port: 8080,
                            scale: "zero",
                            idleTimeoutMs: 60_000,
                            healthPath: "/healthz",
                        },
                    },
                    routes: [
                        { type: "prefix", path: "/api", unit: "api", stripPrefix: true },
                        { type: "prefix", path: "/jobs", unit: "jobs", stripPrefix: true },
                        { type: "fallback", unit: "ui" },
                    ],
                },
            });

            // 1. Static SPA serves with 0 containers started.
            const uiRes = await handler(
                new Request(`http://${hostname}/dashboard`, { headers: { host: hostname } }),
            );
            expect(uiRes.status).toBe(200);
            expect(uiRes.headers.get("x-launchpad-deployment")).toBe(compactId);
            expect(await uiRes.text()).toBe("<h1>Hybrid UI</h1>");
            expect(startCalls).toBe(0);

            // 2. Workerd API serves POST with still 0 containers started.
            const apiRes = await handler(
                new Request(`http://${hostname}/api/echo`, {
                    method: "POST",
                    headers: { host: hostname },
                    body: "ping",
                }),
            );
            expect(apiRes.status).toBe(200);
            expect(await apiRes.json()).toEqual({
                runtime: "workerd",
                path: "/echo",
                body: "ping",
            });
            expect(startCalls).toBe(0);

            // 3. 5 concurrent requests to sleeping `/jobs/run` coalesce into ONE container start!
            const burst = await Promise.all(
                Array.from({ length: 5 }, (_, i) =>
                    handler(
                        new Request(`http://${hostname}/jobs/run?n=${i}`, {
                            method: "POST",
                            headers: { host: hostname },
                            body: `job-${i}`,
                        }),
                    ),
                ),
            );
            expect(startCalls).toBe(1);
            for (const res of burst) {
                expect(res.status).toBe(200);
                expect(res.headers.get("x-launchpad-deployment")).toBe(compactId);
                await res.json();
            }

            // 4. Reaper must NEVER stop a container while a request is in flight.
            inFlightGate = Promise.withResolvers<void>();
            const entered = Promise.withResolvers<void>();
            onInFlightEntered = () => entered.resolve();
            const pendingJob = handler(
                new Request(`http://${hostname}/jobs/slow`, {
                    method: "POST",
                    headers: { host: hostname },
                    body: "slow",
                }),
            );
            await entered.promise;
            nowMs += 120_000;
            expect(await containerAdapter.reapIdle()).toEqual([]);
            expect(stopCalls).toBe(0);
            inFlightGate.resolve();
            inFlightGate = null;
            onInFlightEntered = null;
            const settledJob = await pendingJob;
            expect(settledJob.status).toBe(200);
            await settledJob.json();

            // 5. Once idle >= idleTimeoutMs with 0 active requests, reaper stops the container.
            nowMs += 60_001;
            expect(await containerAdapter.reapIdle()).toEqual(["lp-c-123456789012-jobs"]);
            expect(stopCalls).toBe(1);
            expect(containerState).toBe("stopped");

            // 6. Alias promotion switches all 3 paths atomically and wakes the container on demand.
            store.replaceRoute(writer, {
                aliasId: crypto.randomUUID(),
                hostname: aliasHost,
                operationId: crypto.randomUUID(),
                generation: "1",
                targetDeploymentId: deploymentId,
            });
            const aliasedJob = await handler(
                new Request(`http://${aliasHost}/jobs/wake`, {
                    method: "POST",
                    headers: { host: aliasHost },
                    body: "again",
                }),
            );
            expect(aliasedJob.status).toBe(200);
            await aliasedJob.json();
            expect(startCalls).toBe(2);

            // 7. Protocol-relative path after prefix strip stays confined to container origin.
            const ssrf = await handler(
                new Request(`http://${aliasHost}/jobs//127.0.0.1:9999/secret`, {
                    headers: { host: aliasHost },
                }),
            );
            expect(ssrf.status).toBe(200);
            expect((await ssrf.json()).origin).toBe("http://lp-c-123456789012-jobs.internal:8080");

            // 8. Tombstone immediately returns fixed 404 on all 3 paths.
            store.tombstoneDeployment(writer, { deploymentId });
            for (const p of ["/", "/api/echo", "/jobs/wake"]) {
                const dead = await handler(
                    new Request(`http://${aliasHost}${p}`, { headers: { host: aliasHost } }),
                );
                expect(dead.status).toBe(404);
            }
        } finally {
            store.close();
        }
    });

    it("sends stop?t=10 as a real query parameter and reconciles running containers after restart", async () => {
        let stopPathname = "";
        let stopSearch = "";
        const client = createDockerEngineLifecycleClient({
            fetch: (async (input: URL | RequestInfo) => {
                const url = new URL(input.toString());
                stopPathname = url.pathname;
                stopSearch = url.search;
                return new Response(null, { status: 204 });
            }) as typeof globalThis.fetch,
        });
        await client.stop("lp-c-test");
        expect(stopPathname).toBe("/v1.45/containers/lp-c-test/stop");
        expect(stopSearch).toBe("?t=10");

        let nowMs = 5_000;
        let stoppedName = "";
        const adapter = createContainerRuntimeAdapter({
            lifecycle: {
                async inspectState() {
                    return "running";
                },
                async start() {},
                async stop(name) {
                    stoppedName = name;
                },
            },
            now: () => nowMs,
        });
        await adapter.reconcileTargets([
            {
                runtime: "container",
                containerName: "lp-c-orphan",
                image: `ghcr.io/example/app:1@sha256:${"a".repeat(64)}`,
                port: 8080,
                scale: "zero",
                idleTimeoutMs: 10_000,
                healthPath: "/",
            },
        ]);
        nowMs += 10_001;
        expect(await adapter.reapIdle()).toEqual(["lp-c-orphan"]);
        expect(stoppedName).toBe("lp-c-orphan");
    });

    it("retries idle stop on a later reaper tick when stop rejects and discards stale reconciliation", async () => {
        let nowMs = 1_000;
        let stopAttempts = 0;
        let containerState: ContainerEngineState = "running";
        const reconcileGate = Promise.withResolvers<ContainerEngineState>();
        let inspectCount = 0;
        const target = {
            runtime: "container" as const,
            containerName: "lp-c-retry-test",
            image: `ghcr.io/example/app:1@sha256:${"a".repeat(64)}`,
            port: 8080,
            scale: "zero" as const,
            idleTimeoutMs: 10_000,
            healthPath: "/",
        };

        const adapter = createContainerRuntimeAdapter({
            lifecycle: {
                async inspectState() {
                    inspectCount++;
                    if (inspectCount === 1) return reconcileGate.promise;
                    return containerState;
                },
                async start() {
                    containerState = "running";
                },
                async stop() {
                    stopAttempts++;
                    if (stopAttempts === 1) throw new Error("transient engine failure");
                    containerState = "stopped";
                },
            },
            fetch: (async () =>
                new Response("ok", { status: 200 })) as unknown as typeof globalThis.fetch,
            now: () => nowMs,
        });

        // Start a delayed startup reconciliation.
        const pendingReconcile = adapter.reconcileTargets([target]);

        // Meanwhile a real request wakes/tracks the container and completes.
        const firstRes = await adapter.handle(
            target,
            new Request("http://example.test/", { method: "GET" }),
            {
                deploymentId: "12345678-1234-4123-8123-123456789012",
                hostname: "example.test",
                unitName: "jobs",
                pathname: "/",
                search: "",
            },
        );
        expect(firstRes.status).toBe(200);
        await firstRes.text();

        // First reaper tick fails to stop -> must stay eligible for retry.
        nowMs += 10_001;
        expect(await adapter.reapIdle()).toEqual([]);
        expect(stopAttempts).toBe(1);

        // Next reaper tick retries without requiring another request and succeeds.
        expect(await adapter.reapIdle()).toEqual(["lp-c-retry-test"]);
        expect(stopAttempts).toBe(2);
        expect(containerState).toBe("stopped");

        // Delayed startup inspection now resolves "running" — must be discarded so next request wakes.
        reconcileGate.resolve("running");
        await pendingReconcile;

        const afterStale = await adapter.handle(
            target,
            new Request("http://example.test/", { method: "GET" }),
            {
                deploymentId: "12345678-1234-4123-8123-123456789012",
                hostname: "example.test",
                unitName: "jobs",
                pathname: "/",
                search: "",
            },
        );
        expect(afterStale.status).toBe(200);
        await afterStale.text();
        expect(containerState).toBe("running");
    });
});
