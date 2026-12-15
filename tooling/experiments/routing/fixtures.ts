// Bundled and run inside the worker image, never imported by default tests.
import { createFsBlobStore } from "../../../packages/blob-store/src";
import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { artifactStorageKey } from "../../../packages/services/src";
import { tarGz } from "../../../packages/services/src/testing/tar-fixtures";
import { createDeployPorts } from "../../../apps/worker/src/ports";
import {
    createStaticDeployer,
    RuntimeDeployerRegistry,
} from "../../../apps/worker/src/runtime-deployer";

const resources = await Bun.file("/experiment/resources.json").json();
const blobStore = createFsBlobStore("/data/blobs");
const deployers = new RuntimeDeployerRegistry().register(
    createStaticDeployer({
        dataDir: "/data",
        limits: { maxExpandedBytes: 1024 * 1024, maxEntries: 100, maxDepth: 8 },
        blobStore,
    }),
);
const ports = createDeployPorts({
    deployers,
    router: {
        aliasControlUrl: new URL("http://router:3081"),
        aliasInstanceId: resources.instanceId,
        aliasControlTokenFile: "/credentials/router/control-token",
        aliasRouterEpochFile: "/credentials/router/epoch",
    },
    probe: { proxyUrl: new URL("http://router:3080"), timeoutMs: 120_000, intervalMs: 1000 },
});
const signal = AbortSignal.timeout(600_000);
const fixtures = [];
const created: { app: string; deploymentId: string }[] = [];
for (const app of resources.apps as string[]) {
    const deploymentId = randomUUID();
    const digest = Bun.CryptoHasher.hash("sha256", deploymentId, "hex");
    const storageKey = artifactStorageKey("routing-experiment", digest);
    await mkdir(`/data/${storageKey.substring(0, storageKey.lastIndexOf("/"))}`, {
        recursive: true,
    });
    await writeFile(
        `/data/${storageKey}`,
        tarGz([{ name: "index.html", content: `fixture:${deploymentId}` }]),
    );
    const context = {
        deploymentId,
        appName: app,
        hostname: `${app}.live.example.com`,
        spa: false,
        storageKey,
    };
    created.push({ app, deploymentId });
    await Bun.write("/data/created-apps.json.next", JSON.stringify(created, null, 2));
    await rename("/data/created-apps.json.next", "/data/created-apps.json");
    const manifest = await ports.prepare(context, signal);
    await ports.publish(manifest, signal);
    await ports.verify(context, signal);
    fixtures.push({ ...context, manifest });
    await Bun.write("/data/fixtures.json", JSON.stringify(fixtures, null, 2));
    console.log(JSON.stringify({ event: "fixture-verified", app, deploymentId }));
}
