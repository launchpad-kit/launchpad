import { createFsBlobStore } from "@launchpad-kit/blob-store";
import { SITE, tarGz } from "@launchpad-kit/services/testing";
import { promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DeploymentEffectNotStarted } from "./deployment-errors";
import {
    compactId,
    createStaticDeployer,
    RuntimeDeployerRegistry,
    staticPrefixFor,
} from "./runtime-deployer";
import { LIMITS, tempDir } from "./testing";

let cleanup: (() => Promise<void>) | undefined;

afterEach(async () => {
    await cleanup?.();
    cleanup = undefined;
});

describe("createStaticDeployer", () => {
    it("extracts a validated static archive into BlobStore, inspects, and removes it", async () => {
        const tmp = await tempDir();
        cleanup = tmp.cleanup;
        const storageKey = `artifacts/${"a".repeat(32)}/${"b".repeat(64)}.tar.gz`;
        const archiveFile = path.join(tmp.dir, storageKey);
        await fs.mkdir(path.dirname(archiveFile), { recursive: true });
        await fs.writeFile(archiveFile, tarGz(SITE));

        const blobStore = createFsBlobStore(path.join(tmp.dir, "blobs"));
        const deployer = createStaticDeployer({ dataDir: tmp.dir, limits: LIMITS, blobStore });
        const registry = new RuntimeDeployerRegistry().register(deployer);
        expect(registry.has("static")).toBe(true);

        const deploymentId = "11111111-2222-4333-8444-555555555555";
        const target = await deployer.prepare(
            { name: "web", spec: { spa: true }, storageKey },
            {
                deploymentId,
                appName: "lp-abc1234567",
                hostname: "demo-1234567890-deploy.sites.example.net",
                spa: true,
                storageKey,
            },
            new AbortController().signal,
        );

        expect(target).toEqual({
            runtime: "static",
            prefix: staticPrefixFor(deploymentId),
            spa: true,
        });
        expect(compactId(deploymentId)).toBe("11111111222243338444555555555555");
        expect(await deployer.inspect(target, new AbortController().signal)).toBe("present");
        const index = await blobStore.get(`${target.prefix}index.html`);
        expect(index).not.toBeNull();

        await deployer.remove(target, { deploymentId }, new AbortController().signal);
        expect(await deployer.inspect(target, new AbortController().signal)).toBe("missing");
    });

    it("throws DeploymentEffectNotStarted when archive is missing", async () => {
        const tmp = await tempDir();
        cleanup = tmp.cleanup;
        const blobStore = createFsBlobStore(path.join(tmp.dir, "blobs"));
        const deployer = createStaticDeployer({ dataDir: tmp.dir, limits: LIMITS, blobStore });

        await expect(
            deployer.prepare(
                { name: "web", spec: { spa: false }, storageKey: "org1/missing.tar.gz" },
                {
                    deploymentId: "11111111-2222-4333-8444-555555555555",
                    appName: "lp-abc1234567",
                    hostname: "demo-1234567890-deploy.sites.example.net",
                    spa: false,
                    storageKey: "org1/missing.tar.gz",
                },
                new AbortController().signal,
            ),
        ).rejects.toThrow(DeploymentEffectNotStarted);
    });
});
