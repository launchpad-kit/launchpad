import { createFsBlobStore } from "@launchpad-kit/blob-store";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { initializeRouterState, openRouterState } from "../store";
import { createDataHandler } from "./data";
import { createStaticRuntimeAdapter, RuntimeAdapterRegistry } from "./runtime-adapter";
import { createWorkerdRuntimeAdapter } from "./workerd-adapter";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "lp-workerd-adapter-")));
    tempDirs.push(dir);
    return dir;
}

afterEach(async () => {
    while (tempDirs.length > 0) {
        await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
    }
});

describe("WorkerdRuntimeAdapter & multi-unit hybrid routing", () => {
    it("composes static SPA + workerd /api/* (with POST body) + SSR filesystem-first routing", async () => {
        const dir = await makeTempDir();
        const stateFile = path.join(dir, "routes.sqlite");
        const instanceId = crypto.randomUUID();
        const epoch = crypto.randomUUID();
        const token = "a".repeat(64);
        const appsDomain = "apps.example";

        initializeRouterState(stateFile, { instanceId, appsDomain }, { epoch, token });
        const store = openRouterState(stateFile, { instanceId, appsDomain });
        const blobStore = createFsBlobStore(path.join(dir, "blobs"));

        const fakeWorkerdFetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
            const url = new URL(input.toString());
            const headers = new Headers(init?.headers);
            const body = init?.body ? await new Response(init.body).text() : "";
            return Response.json({
                workerId: headers.get("x-launchpad-worker-id"),
                unit: headers.get("x-launchpad-unit"),
                method: init?.method,
                path: url.pathname + url.search,
                host: headers.get("x-forwarded-host"),
                body,
            });
        }) as typeof globalThis.fetch;

        const adapters = new RuntimeAdapterRegistry()
            .register(createStaticRuntimeAdapter(blobStore))
            .register(
                createWorkerdRuntimeAdapter({
                    origin: new URL("http://workerd.internal:8787"),
                    maxBodyBytes: 64,
                    timeoutMs: 200,
                    fetch: fakeWorkerdFetch,
                }),
            );
        const handler = createDataHandler(store, { adapters });

        try {
            const writer = store.authenticate({ instanceId, epoch, token });
            const deploymentId = crypto.randomUUID();
            const compactDeploymentId = deploymentId.replaceAll("-", "");
            const hostname = "ssr-1234567890-deploy.apps.example";

            await blobStore.put(
                "sites/1234567890/assets/app.css",
                new TextEncoder().encode("body{color:red}"),
            );

            // Hybrid SSR + API manifest:
            // 1. `/api` -> workerd `api` unit (stripPrefix: true)
            // 2. filesystem check on static `assets` unit
            // 3. fallback to workerd `ssr` unit
            store.registerDeployment(writer, {
                deploymentId,
                hostname,
                manifest: {
                    version: 1,
                    deploymentId,
                    hostname,
                    units: {
                        assets: { runtime: "static", prefix: "sites/1234567890/", spa: false },
                        api: {
                            runtime: "workerd",
                            workerId: "w-api-1",
                            bundleKey: "workers/1234567890/api/index.js",
                            compatibilityDate: "2026-12-01",
                            entrypoint: "index.js",
                        },
                        ssr: {
                            runtime: "workerd",
                            workerId: "w-ssr-1",
                            bundleKey: "workers/1234567890/ssr/index.js",
                            compatibilityDate: "2026-12-01",
                            entrypoint: "index.js",
                        },
                    },
                    routes: [
                        { type: "prefix", path: "/api", unit: "api", stripPrefix: true },
                        { type: "filesystem", unit: "assets" },
                        { type: "fallback", unit: "ssr" },
                    ],
                },
            });

            // 1. Static asset hits `filesystem` rule directly from BlobStore
            const css = await handler(
                new Request(`http://${hostname}/assets/app.css`, { headers: { host: hostname } }),
            );
            expect(css.status).toBe(200);
            expect(css.headers.get("content-type")).toBe("text/css; charset=utf-8");
            expect(await css.text()).toBe("body{color:red}");

            // 2. POST /api/echo hits `api` workerd unit with stripped prefix and body intact
            const apiRes = await handler(
                new Request(`http://${hostname}/api/echo?x=1`, {
                    method: "POST",
                    headers: {
                        host: hostname,
                        "content-type": "application/json",
                        "x-launchpad-worker-id": "spoofed",
                    },
                    body: JSON.stringify({ hello: "world" }),
                }),
            );
            expect(apiRes.status).toBe(200);
            expect(apiRes.headers.get("x-launchpad-deployment")).toBe(compactDeploymentId);
            expect(await apiRes.json()).toEqual({
                workerId: "w-api-1",
                unit: "api",
                method: "POST",
                path: "/echo?x=1",
                host: hostname,
                body: '{"hello":"world"}',
            });

            // 3. Unknown HTML page misses `filesystem` and falls back to `ssr` workerd unit
            const ssrRes = await handler(
                new Request(`http://${hostname}/blog/post-1`, { headers: { host: hostname } }),
            );
            expect(ssrRes.status).toBe(200);
            expect(await ssrRes.json()).toMatchObject({
                workerId: "w-ssr-1",
                unit: "ssr",
                path: "/blog/post-1",
            });

            // 4. Oversized body returns 413
            const huge = await handler(
                new Request(`http://${hostname}/api/echo`, {
                    method: "POST",
                    headers: { host: hostname },
                    body: "x".repeat(128),
                }),
            );
            expect(huge.status).toBe(413);

            // 5. Protocol-relative path after prefix strip never replaces workerd origin
            let observedOrigin = "";
            const originCheckAdapters = new RuntimeAdapterRegistry().register(
                createWorkerdRuntimeAdapter({
                    origin: new URL("http://workerd.internal:8787"),
                    fetch: (async (input: URL | RequestInfo, init?: RequestInit) => {
                        const url = new URL(input.toString());
                        observedOrigin = url.origin;
                        const h = new Headers(init?.headers);
                        expect(h.get("x-hop-secret")).toBeNull();
                        return new Response("ok", {
                            headers: { connection: "x-resp-hop", "x-resp-hop": "drop" },
                        });
                    }) as typeof globalThis.fetch,
                }),
            );
            const originHandler = createDataHandler(store, { adapters: originCheckAdapters });
            const ssrfAttempt = await originHandler(
                new Request(`http://${hostname}/api//127.0.0.1:9999/private`, {
                    headers: {
                        host: hostname,
                        connection: "x-hop-secret",
                        "x-hop-secret": "should-not-forward",
                    },
                }),
            );
            expect(ssrfAttempt.status).toBe(200);
            expect(observedOrigin).toBe("http://workerd.internal:8787");
            expect(ssrfAttempt.headers.get("x-resp-hop")).toBeNull();
        } finally {
            store.close();
        }
    });
});
