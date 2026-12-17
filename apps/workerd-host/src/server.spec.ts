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

const fakeRuntime: WorkerRuntimeManager = {
    async ensureRunning(record) {
        started.push(record);
        return { origin: "http://127.0.0.1:49999" };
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
});

afterEach(async () => {
    store.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
});

describe("workerd-host control and data planes", () => {
    it("registers, inspects, dispatches, and deletes a worker", async () => {
        const control = createControlHandler({ store, runtime: fakeRuntime });
        const data = createDataHandler({
            store,
            runtime: fakeRuntime,
            fetch: (async (url: string | URL, init?: RequestInit) => {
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

        const dataRes = await data(
            new Request("http://data/hello?x=1", {
                headers: { "x-launchpad-worker-id": "lp-abc-123" },
            }),
        );
        expect(dataRes.status).toBe(200);
        expect(await dataRes.text()).toBe("proxied:/hello:GET");
        expect(started).toHaveLength(1);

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
