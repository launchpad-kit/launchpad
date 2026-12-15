import { createFsBlobStore } from "@launchpad-kit/blob-store";
import { tarGz } from "@launchpad-kit/services/testing";
import { promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DeploymentEffectNotStarted } from "./deployment-errors";
import { LIMITS, tempDir } from "./testing";
import {
    createWorkerdControlClient,
    createWorkerdDeployer,
    workerdWorkerId,
} from "./workerd-deployer";

let cleanup: (() => Promise<void>) | undefined;

afterEach(async () => {
    await cleanup?.();
    cleanup = undefined;
});

describe("WorkerdDeployer", () => {
    it("uploads validated JS bundle to BlobStore, injects decrypted env, registers, inspects, and removes", async () => {
        const tmp = await tempDir();
        cleanup = tmp.cleanup;

        const storageKey = `artifacts/${"a".repeat(32)}/${"c".repeat(64)}.tar.gz`;
        const archivePath = path.join(tmp.dir, storageKey);
        await fs.mkdir(path.dirname(archivePath), { recursive: true });
        await fs.writeFile(
            archivePath,
            tarGz([
                {
                    name: "index.js",
                    content: "export default { fetch() { return new Response('ok'); } };",
                },
            ]),
        );

        const registered = new Map<string, unknown>();
        const fakeFetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
            const url = new URL(input.toString());
            const workerId = decodeURIComponent(url.pathname.split("/").at(-1)!);
            if (init?.method === "PUT") {
                registered.set(workerId, JSON.parse(String(init.body)));
                return new Response(null, { status: 200 });
            }
            if (init?.method === "GET") {
                return new Response(null, { status: registered.has(workerId) ? 200 : 404 });
            }
            if (init?.method === "DELETE") {
                registered.delete(workerId);
                return new Response(null, { status: 204 });
            }
            return new Response(null, { status: 405 });
        }) as typeof globalThis.fetch;

        const blobStore = createFsBlobStore(path.join(tmp.dir, "blobs"));
        const workerd = createWorkerdControlClient({
            baseUrl: new URL("http://workerd.internal:8788"),
            fetch: fakeFetch,
        });
        const deployer = createWorkerdDeployer({
            dataDir: tmp.dir,
            limits: LIMITS,
            blobStore,
            workerd,
            readUnitEnv: async () => ({ API_TOKEN: "secret-123" }),
        });

        const deploymentId = "11111111-2222-4333-8444-555555555555";
        const target = await deployer.prepare(
            {
                name: "api",
                spec: { entrypoint: "index.js", compatibilityDate: "2026-12-01" },
                storageKey,
            },
            {
                deploymentId,
                appName: "lp-abc1234567",
                hostname: "demo-1234567890-deploy.sites.example.net",
                spa: false,
                storageKey,
            },
            new AbortController().signal,
        );

        expect(target.workerId).toBe(workerdWorkerId(deploymentId, "api"));
        expect(workerdWorkerId(deploymentId, `${"a".repeat(47)}b`)).not.toBe(
            workerdWorkerId(deploymentId, `${"a".repeat(47)}c`),
        );
        expect(registered.get(target.workerId)).toEqual({
            bundleKey: target.bundleKey,
            compatibilityDate: "2026-12-01",
            entrypoint: "index.js",
            env: { API_TOKEN: "secret-123" },
        });
        expect(await blobStore.head(target.bundleKey)).not.toBeNull();
        expect(await deployer.inspect(target, new AbortController().signal)).toBe("present");

        await deployer.remove(target, { deploymentId }, new AbortController().signal);
        expect(await deployer.inspect(target, new AbortController().signal)).toBe("missing");
        expect(await blobStore.head(target.bundleKey)).toBeNull();
    });

    it("rejects bundles missing the configured entrypoint before contacting workerd", async () => {
        const tmp = await tempDir();
        cleanup = tmp.cleanup;
        const storageKey = `artifacts/${"a".repeat(32)}/${"d".repeat(64)}.tar.gz`;
        const archivePath = path.join(tmp.dir, storageKey);
        await fs.mkdir(path.dirname(archivePath), { recursive: true });
        await fs.writeFile(
            archivePath,
            tarGz([{ name: "other.js", content: "export default {};" }]),
        );

        const blobStore = createFsBlobStore(path.join(tmp.dir, "blobs"));
        const workerd = createWorkerdControlClient({
            baseUrl: new URL("http://workerd.internal:8788"),
            fetch: (async () => {
                throw new Error("should not be called");
            }) as unknown as typeof globalThis.fetch,
        });
        const deployer = createWorkerdDeployer({
            dataDir: tmp.dir,
            limits: LIMITS,
            blobStore,
            workerd,
        });

        await expect(
            deployer.prepare(
                { name: "api", spec: { entrypoint: "index.js" }, storageKey },
                {
                    deploymentId: "11111111-2222-4333-8444-555555555555",
                    appName: "lp-abc1234567",
                    hostname: "demo-1234567890-deploy.sites.example.net",
                    spa: false,
                    storageKey,
                },
                new AbortController().signal,
            ),
        ).rejects.toThrow(DeploymentEffectNotStarted);
    });
});
