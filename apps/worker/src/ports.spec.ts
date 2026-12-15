import {
    createControlHandler,
    initializeRouterState,
    openRouterState,
} from "@launchpad-kit/alias-router";
import { createFsBlobStore } from "@launchpad-kit/blob-store";
import { SITE, tarGz } from "@launchpad-kit/services/testing";
import { promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DeploymentEffectNotStarted } from "./deployment-errors";
import { createContainerDeployer, createDockerEngineDeployClient } from "./container-deployer";
import { createDeployPorts } from "./ports";
import { createStaticDeployer, RuntimeDeployerRegistry } from "./runtime-deployer";
import { LIMITS, tempDir } from "./testing";

let cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
});

describe("createDeployPorts", () => {
    it("prepares static unit into BlobStore and publishes manifest to router control plane", async () => {
        const tmp = await tempDir();
        cleanups.push(tmp.cleanup);

        const storageKey = `artifacts/${"a".repeat(32)}/${"b".repeat(64)}.tar.gz`;
        const archivePath = path.join(tmp.dir, storageKey);
        await fs.mkdir(path.dirname(archivePath), { recursive: true });
        await fs.writeFile(archivePath, tarGz(SITE));

        const stateFile = path.join(tmp.dir, "routes.sqlite");
        const instanceId = "11111111-2222-4333-8444-555555555555";
        const epoch = "22222222-2222-4333-8444-555555555555";
        const token = "b".repeat(64);
        const tokenFile = path.join(tmp.dir, "token");
        const epochFile = path.join(tmp.dir, "epoch");
        await fs.writeFile(tokenFile, token, { mode: 0o600 });
        await fs.writeFile(epochFile, epoch, { mode: 0o600 });

        initializeRouterState(
            stateFile,
            { instanceId, appsDomain: "sites.example.net" },
            { epoch, token },
        );
        const store = openRouterState(stateFile, { instanceId, appsDomain: "sites.example.net" });
        cleanups.push(async () => store.close());
        const control = createControlHandler(store);
        const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (r) => control(r) });
        cleanups.push(async () => void server.stop(true));

        const blobStore = createFsBlobStore(path.join(tmp.dir, "blobs"));
        const deployers = new RuntimeDeployerRegistry().register(
            createStaticDeployer({ dataDir: tmp.dir, limits: LIMITS, blobStore }),
        );
        const ports = createDeployPorts({
            deployers,
            router: {
                aliasControlUrl: new URL(`http://127.0.0.1:${server.port}`),
                aliasInstanceId: instanceId,
                aliasControlTokenFile: tokenFile,
                aliasRouterEpochFile: epochFile,
            },
            probe: { proxyUrl: new URL("http://127.0.0.1:1"), timeoutMs: 1000, intervalMs: 100 },
        });

        const deploymentId = "33333333-2222-4333-8444-555555555555";
        const hostname = "demo-1234567890-deploy.sites.example.net";
        const manifest = await ports.prepare(
            { deploymentId, appName: "lp-abc1234567", hostname, spa: true, storageKey },
            new AbortController().signal,
        );
        await ports.publish(manifest, new AbortController().signal);

        const stored = store.readDeploymentByHostname(hostname);
        expect(stored?.state).toBe("active");
        expect(stored?.manifest).toEqual(manifest);
    });

    it("parses JSON-stringified jsonb unit specs from loadUnits and dispatches multi-runtime deployers", async () => {
        const tmp = await tempDir();
        cleanups.push(tmp.cleanup);

        const storageKey = `artifacts/${"a".repeat(32)}/${"c".repeat(64)}.tar.gz`;
        const archivePath = path.join(tmp.dir, storageKey);
        await fs.mkdir(path.dirname(archivePath), { recursive: true });
        await fs.writeFile(archivePath, tarGz(SITE));

        const blobStore = createFsBlobStore(path.join(tmp.dir, "blobs"));
        const engine = createDockerEngineDeployClient({
            fetch: (async (input: URL | RequestInfo, init?: RequestInit) => {
                const url = new URL(input.toString());
                if (init?.method === "POST" && url.pathname === "/v1.45/containers/create") {
                    return Response.json({ Id: "c1" }, { status: 201 });
                }
                return new Response(null, { status: 204 });
            }) as typeof globalThis.fetch,
        });
        const deployers = new RuntimeDeployerRegistry()
            .register(createStaticDeployer({ dataDir: tmp.dir, limits: LIMITS, blobStore }))
            .register(createContainerDeployer({ engine, network: "launchpad-apps" }));

        const ports = createDeployPorts({
            deployers,
            router: {
                aliasControlUrl: new URL("http://127.0.0.1:1"),
                aliasInstanceId: "11111111-2222-4333-8444-555555555555",
                aliasControlTokenFile: "/dev/null",
                aliasRouterEpochFile: "/dev/null",
            },
            probe: { proxyUrl: new URL("http://127.0.0.1:1"), timeoutMs: 1000, intervalMs: 100 },
            loadUnits: async () => [
                {
                    name: "ui",
                    runtime: "static",
                    spec: JSON.stringify({ runtime: "static", spa: true }),
                    storageKey,
                },
                {
                    name: "jobs",
                    runtime: "container",
                    spec: JSON.stringify({
                        runtime: "container",
                        image: `ghcr.io/example/jobs:1@sha256:${"a".repeat(64)}`,
                        port: 8080,
                        scale: "zero",
                    }),
                },
            ],
        });

        const manifest = await ports.prepare(
            {
                deploymentId: "44444444-2222-4333-8444-555555555555",
                appName: "lp-abc1234567",
                hostname: "multi-1234567890-deploy.sites.example.net",
                spa: false,
                storageKey,
            },
            new AbortController().signal,
        );

        expect(Object.keys(manifest.units).sort()).toEqual(["jobs", "ui"]);
        expect(manifest.units.ui).toMatchObject({ runtime: "static", spa: true });
        expect(manifest.units.jobs).toMatchObject({
            runtime: "container",
            port: 8080,
            scale: "zero",
        });
        expect(manifest.routes).toEqual([
            { type: "prefix", path: "/jobs", unit: "jobs", stripPrefix: true },
            { type: "fallback", unit: "ui" },
        ]);
    });

    it("assigns distinct blob prefixes to multiple static units and rolls back earlier units on later failure", async () => {
        const tmp = await tempDir();
        cleanups.push(tmp.cleanup);

        const storageKey = `artifacts/${"a".repeat(32)}/${"d".repeat(64)}.tar.gz`;
        const archivePath = path.join(tmp.dir, storageKey);
        await fs.mkdir(path.dirname(archivePath), { recursive: true });
        await fs.writeFile(archivePath, tarGz(SITE));

        const blobStore = createFsBlobStore(path.join(tmp.dir, "blobs"));
        const removedContainers: string[] = [];
        let failRemove = false;
        const engine = createDockerEngineDeployClient({
            fetch: (async (input: URL | RequestInfo, init?: RequestInit) => {
                const url = new URL(input.toString());
                if (init?.method === "POST" && url.pathname === "/v1.45/containers/create") {
                    return Response.json({ Id: "c1" }, { status: 201 });
                }
                if (init?.method === "DELETE") {
                    if (failRemove) return new Response("err", { status: 500 });
                    removedContainers.push(url.pathname);
                    return new Response(null, { status: 204 });
                }
                return new Response(null, { status: 204 });
            }) as typeof globalThis.fetch,
        });
        const deployers = new RuntimeDeployerRegistry()
            .register(createStaticDeployer({ dataDir: tmp.dir, limits: LIMITS, blobStore }))
            .register(createContainerDeployer({ engine, network: "launchpad-apps" }));

        const router = {
            aliasControlUrl: new URL("http://127.0.0.1:1"),
            aliasInstanceId: "11111111-2222-4333-8444-555555555555",
            aliasControlTokenFile: "/dev/null",
            aliasRouterEpochFile: "/dev/null",
        };
        const probe = { proxyUrl: new URL("http://127.0.0.1:1"), timeoutMs: 1000, intervalMs: 100 };

        // 1. Two static units (including `web` + `assets`) get non-overlapping prefixes.
        const multiStaticPorts = createDeployPorts({
            deployers,
            router,
            probe,
            loadUnits: async () => [
                { name: "assets", runtime: "static", spec: { spa: false }, storageKey },
                { name: "web", runtime: "static", spec: { spa: true }, storageKey },
            ],
        });
        const staticManifest = await multiStaticPorts.prepare(
            {
                deploymentId: "55555555-2222-4333-8444-555555555555",
                appName: "lp-abc1234567",
                hostname: "twostatic-1234567890-deploy.sites.example.net",
                spa: false,
                storageKey,
            },
            new AbortController().signal,
        );
        expect(
            staticManifest.units.assets?.runtime === "static" && staticManifest.units.assets.prefix,
        ).toBe("sites/55555555222243338444555555555555/units/assets/");
        expect(
            staticManifest.units.web?.runtime === "static" && staticManifest.units.web.prefix,
        ).toBe("sites/55555555222243338444555555555555/units/web/");

        // 2. When a later unit fails with DeploymentEffectNotStarted, earlier unit is rolled back.
        const rollbackPorts = createDeployPorts({
            deployers,
            router,
            probe,
            loadUnits: async () => [
                {
                    name: "a",
                    runtime: "container",
                    spec: { image: `ghcr.io/example/a:1@sha256:${"a".repeat(64)}`, scale: "zero" },
                },
                {
                    name: "z",
                    runtime: "container",
                    spec: { image: "nginx:latest", scale: "zero" },
                },
            ],
        });
        await expect(
            rollbackPorts.prepare(
                {
                    deploymentId: "66666666-2222-4333-8444-555555555555",
                    appName: "lp-abc1234567",
                    hostname: "rollback-1234567890-deploy.sites.example.net",
                    spa: false,
                    storageKey,
                },
                new AbortController().signal,
            ),
        ).rejects.toBeInstanceOf(DeploymentEffectNotStarted);
        expect(removedContainers).toHaveLength(1);

        // 3. When rollback itself fails, throw a non-DeploymentEffectNotStarted error so runner reconciles.
        failRemove = true;
        await expect(
            rollbackPorts.prepare(
                {
                    deploymentId: "77777777-2222-4333-8444-555555555555",
                    appName: "lp-abc1234567",
                    hostname: "reconcile-1234567890-deploy.sites.example.net",
                    spa: false,
                    storageKey,
                },
                new AbortController().signal,
            ),
        ).rejects.toSatisfy(
            (err: unknown) => err instanceof Error && !(err instanceof DeploymentEffectNotStarted),
        );
    });
});
