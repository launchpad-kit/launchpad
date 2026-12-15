import {
    createControlHandler,
    initializeRouterState,
    openRouterState,
} from "@launchpad-kit/alias-router";
import { createFsBlobStore } from "@launchpad-kit/blob-store";
import { promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLifecyclePorts } from "./lifecycle-ports";
import { createStaticDeployer, RuntimeDeployerRegistry, staticPrefixFor } from "./runtime-deployer";
import { LIMITS, tempDir } from "./testing";

let cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!();
});

describe("createLifecyclePorts", () => {
    it("tombstones deployment in router and removes static blobs", async () => {
        const tmp = await tempDir();
        cleanups.push(tmp.cleanup);

        const stateFile = path.join(tmp.dir, "routes.sqlite");
        const instanceId = "11111111-2222-4333-8444-555555555555";
        const epoch = "22222222-2222-4333-8444-555555555555";
        const token = "c".repeat(64);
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

        const deploymentId = "44444444-2222-4333-8444-555555555555";
        const hostname = "demo-1234567890-deploy.sites.example.net";
        const prefix = staticPrefixFor(deploymentId);
        const manifest = {
            version: 1 as const,
            deploymentId,
            hostname,
            units: { web: { runtime: "static" as const, prefix, spa: false } },
            routes: [{ type: "fallback" as const, unit: "web" }],
        };
        const writer = store.authenticate({ instanceId, epoch, token });
        store.registerDeployment(writer, { deploymentId, hostname, manifest });

        const blobStore = createFsBlobStore(path.join(tmp.dir, "blobs"));
        await blobStore.put(`${prefix}index.html`, new TextEncoder().encode("<h1>hi</h1>"));

        const deployers = new RuntimeDeployerRegistry().register(
            createStaticDeployer({ dataDir: tmp.dir, limits: LIMITS, blobStore }),
        );
        const ports = createLifecyclePorts({
            deployers,
            router: {
                aliasControlUrl: new URL(`http://127.0.0.1:${server.port}`),
                aliasInstanceId: instanceId,
                aliasControlTokenFile: tokenFile,
                aliasRouterEpochFile: epochFile,
            },
        });

        await ports.unpublish(deploymentId, new AbortController().signal);
        expect(store.readDeploymentByHostname(hostname)?.state).toBe("tombstoned");

        await ports.removeUnits(
            { deploymentId, appName: "lp-abc1234567", manifest },
            new AbortController().signal,
        );
        expect(await blobStore.hasPrefix(prefix)).toBe(false);
    });
});
