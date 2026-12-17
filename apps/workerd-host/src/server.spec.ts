import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { WorkerRuntimeManager } from "./runtime";
import { createControlHandler, createDataHandler } from "./server";
import { WorkerStore, type WorkerRecord } from "./store";

let tmpDir = "";
let store: WorkerStore;
let stopped: string[] = [];
let started: WorkerRecord[] = [];
let releasedCount = 0;

const fakeRuntime: WorkerRuntimeManager = {
    async acquire(record) {
        started.push(record);
        return {
            origin: "http://127.0.0.1:49999",
            release: () => {
                releasedCount++;
            },
        };
    },
    async withWorkerLock(workerId, fn) {
        return fn({
            stop: async () => {
                stopped.push(workerId);
            },
        });
    },
    async stop(workerId) {
        stopped.push(workerId);
    },
    async reapIdle() {
        return 0;
    },
    async stopAll() {},
};

beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "workerd-host-test-"));
    store = new WorkerStore(path.join(tmpDir, "workers.sqlite"));
    stopped = [];
    started = [];
    releasedCount = 0;
});

afterEach(async () => {
    store.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
});

describe("workerd-host control and data planes", () => {
    it("registers, inspects, dispatches, and deletes a worker", async () => {
        const control = createControlHandler({ store, runtime: fakeRuntime });
        let capturedUrl = "";
        let capturedHost: string | null = null;
        let capturedDecompress: unknown;
        const data = createDataHandler({
            store,
            runtime: fakeRuntime,
            fetch: (async (url: string | URL, init?: RequestInit & { decompress?: boolean }) => {
                capturedUrl = url.toString();
                capturedHost = new Headers(init?.headers).get("host");
                capturedDecompress = init?.decompress;
                return new Response(`proxied:${new URL(url).pathname}:${init?.method}`, {
                    status: 200,
                });
            }) as typeof fetch,
        });

        expect((await control(new Request("http://control/healthz"))).status).toBe(200);
        expect((await control(new Request("http://control/v1/workers/lp-abc-123"))).status).toBe(
            404,
        );

        const putRes = await control(
            new Request("http://control/v1/workers/lp-abc-123", {
                method: "PUT",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    bundleKey: "workers/abc/api/index.js",
                    compatibilityDate: "2026-12-01",
                    entrypoint: "index.js",
                    env: { FOO: "bar" },
                }),
            }),
        );
        expect(putRes.status).toBe(200);
        expect(stopped).toEqual(["lp-abc-123"]);

        const getRes = await control(new Request("http://control/v1/workers/lp-abc-123"));
        expect(getRes.status).toBe(200);
        expect(await getRes.json()).toMatchObject({
            workerId: "lp-abc-123",
            bundleKey: "workers/abc/api/index.js",
            entrypoint: "index.js",
        });

        // Leading // in path must stay anchored to isolate origin (no SSRF), and Host prefers x-forwarded-host.
        const dataRes = await data(
            new Request("http://data//127.0.0.1:8788/secret?x=1", {
                headers: {
                    host: "workerd:8787",
                    "x-forwarded-host": "app.example.com",
                    "x-launchpad-worker-id": "lp-abc-123",
                },
            }),
        );
        expect(dataRes.status).toBe(200);
        expect(await dataRes.text()).toBe("proxied://127.0.0.1:8788/secret:GET");
        expect(capturedUrl).toBe("http://127.0.0.1:49999//127.0.0.1:8788/secret?x=1");
        expect(capturedHost).toBe("app.example.com");
        expect(capturedDecompress).toBe(false);
        expect(started).toHaveLength(1);
        expect(releasedCount).toBe(1);

        const delRes = await control(
            new Request("http://control/v1/workers/lp-abc-123", { method: "DELETE" }),
        );
        expect(delRes.status).toBe(204);
        expect(
            (
                await data(
                    new Request("http://data/hello", {
                        headers: { "x-launchpad-worker-id": "lp-abc-123" },
                    }),
                )
            ).status,
        ).toBe(404);
    });

    it("rejects NUL bytes in entrypoint or env without stopping existing worker", async () => {
        const control = createControlHandler({ store, runtime: fakeRuntime });
        const badEntry = await control(
            new Request("http://control/v1/workers/lp-nul", {
                method: "PUT",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    bundleKey: "workers/abc/api/index.js",
                    compatibilityDate: "2026-12-01",
                    entrypoint: "index\0.js",
                    env: {},
                }),
            }),
        );
        expect(badEntry.status).toBe(400);
        expect(stopped).toEqual([]);

        const badEnv = await control(
            new Request("http://control/v1/workers/lp-nul", {
                method: "PUT",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                    bundleKey: "workers/abc/api/index.js",
                    compatibilityDate: "2026-12-01",
                    entrypoint: "index.js",
                    env: { FOO: "a\0b" },
                }),
            }),
        );
        expect(badEnv.status).toBe(400);
        expect(stopped).toEqual([]);
    });

    it("preserves __proto__ as an own env binding", async () => {
        const control = createControlHandler({ store, runtime: fakeRuntime });
        const putRes = await control(
            new Request("http://control/v1/workers/lp-proto", {
                method: "PUT",
                headers: { "content-type": "application/json" },
                body: '{"bundleKey":"workers/a/b/index.js","compatibilityDate":"2026-12-01","entrypoint":"index.js","env":{"__proto__":"val"}}',
            }),
        );
        expect(putRes.status).toBe(200);
        expect(store.get("lp-proto")?.env).toEqual(JSON.parse('{"__proto__":"val"}'));
    });

    it("enforces bearer token auth on control plane when tokenFile is configured", async () => {
        const tokenFile = path.join(tmpDir, "token");
        await fs.writeFile(tokenFile, "super-secret-token\n", { mode: 0o600 });
        const control = createControlHandler({ store, runtime: fakeRuntime, tokenFile });

        expect((await control(new Request("http://control/healthz"))).status).toBe(200);
        expect((await control(new Request("http://control/v1/workers/lp-1"))).status).toBe(401);
        expect(
            (
                await control(
                    new Request("http://control/v1/workers/lp-1", {
                        headers: { authorization: "Bearer wrong" },
                    }),
                )
            ).status,
        ).toBe(401);
        expect(
            (
                await control(
                    new Request("http://control/v1/workers/lp-1", {
                        headers: { authorization: "Bearer super-secret-token" },
                    }),
                )
            ).status,
        ).toBe(404);
    });
});
