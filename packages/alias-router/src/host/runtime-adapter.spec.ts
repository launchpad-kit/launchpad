import { createFsBlobStore } from "@launchpad-kit/blob-store";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { initializeRouterState, openRouterState } from "../store";
import { createDataHandler } from "./data";
import {
    confineStaticPath,
    createStaticRuntimeAdapter,
    RuntimeAdapterRegistry,
} from "./runtime-adapter";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "lp-static-adapter-")));
    tempDirs.push(dir);
    return dir;
}

afterEach(async () => {
    while (tempDirs.length > 0) {
        await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
    }
});

describe("confineStaticPath", () => {
    it("confines clean paths and rejects traversal", () => {
        expect(confineStaticPath("/")).toBe("");
        expect(confineStaticPath("/assets/app.js")).toBe("assets/app.js");
        expect(confineStaticPath("/docs/")).toBe("docs");
        for (const bad of [
            "/../etc/passwd",
            "/%2e%2e/secret",
            "/a/./b",
            "/a//b",
            "/a\\b",
            "/a\0b",
            "relative",
            "/%E0%A4%A",
        ]) {
            expect(confineStaticPath(bad), bad).toBeNull();
        }
    });
});

describe("StaticRuntimeAdapter + manifest data plane", () => {
    it("serves static files, SPA fallback, ETag 304, alias promotion, and tombstone 404 with 0 containers", async () => {
        const dir = await makeTempDir();
        const stateFile = path.join(dir, "routes.sqlite");
        const instanceId = crypto.randomUUID();
        const epoch = crypto.randomUUID();
        const token = "a".repeat(64);
        const appsDomain = "apps.example";

        initializeRouterState(stateFile, { instanceId, appsDomain }, { epoch, token });
        const store = openRouterState(stateFile, { instanceId, appsDomain });
        const blobStore = createFsBlobStore(path.join(dir, "blobs"));
        const adapters = new RuntimeAdapterRegistry().register(
            createStaticRuntimeAdapter(blobStore),
        );
        const handler = createDataHandler(store, { adapters });

        try {
            const writer = store.authenticate({ instanceId, epoch, token });
            const deploymentId = crypto.randomUUID();
            const hostname = "demo-1234567890-deploy.apps.example";
            const aliasHost = "view-demo-1234567890.apps.example";

            await blobStore.put(
                "sites/1234567890/index.html",
                new TextEncoder().encode("<h1>Home</h1>"),
            );
            await blobStore.put(
                "sites/1234567890/assets/app.js",
                new TextEncoder().encode("console.log(1);"),
            );

            store.registerDeployment(writer, {
                deploymentId,
                hostname,
                manifest: {
                    version: 1,
                    deploymentId,
                    hostname,
                    units: {
                        web: { runtime: "static", prefix: "sites/1234567890/", spa: true },
                    },
                    routes: [{ type: "fallback", unit: "web" }],
                },
            });

            const compactDeploymentId = deploymentId.replaceAll("-", "");
            // 1. Direct preview hostname
            const home = await handler(
                new Request(`http://${hostname}/`, { headers: { host: hostname } }),
            );
            expect(home.status).toBe(200);
            expect(home.headers.get("x-launchpad-deployment")).toBe(compactDeploymentId);
            expect(home.headers.get("x-content-type-options")).toBe("nosniff");
            expect(home.headers.get("content-type")).toBe("text/html; charset=utf-8");
            expect(await home.text()).toBe("<h1>Home</h1>");
            const etag = home.headers.get("etag")!;
            expect(etag).toBeTruthy();

            // 2. Conditional GET -> 304
            const notModified = await handler(
                new Request(`http://${hostname}/`, {
                    headers: { host: hostname, "if-none-match": etag },
                }),
            );
            expect(notModified.status).toBe(304);
            expect(notModified.headers.get("x-launchpad-deployment")).toBe(compactDeploymentId);

            // 3. SPA fallback on unknown nested route
            const spaRoute = await handler(
                new Request(`http://${hostname}/dashboard/settings`, {
                    headers: { host: hostname },
                }),
            );
            expect(spaRoute.status).toBe(200);
            expect(await spaRoute.text()).toBe("<h1>Home</h1>");

            // 4. Static enforces GET/HEAD/OPTIONS only
            const post = await handler(
                new Request(`http://${hostname}/`, {
                    method: "POST",
                    headers: { host: hostname },
                }),
            );
            expect(post.status).toBe(405);

            // 5. Alias promotion routes through the same manifest
            store.replaceRoute(writer, {
                aliasId: crypto.randomUUID(),
                hostname: aliasHost,
                operationId: crypto.randomUUID(),
                generation: "1",
                targetDeploymentId: deploymentId,
            });
            const aliased = await handler(
                new Request(`http://${aliasHost}/assets/app.js`, {
                    headers: { host: aliasHost },
                }),
            );
            expect(aliased.status).toBe(200);
            expect(aliased.headers.get("x-launchpad-deployment")).toBe(compactDeploymentId);
            expect(await aliased.text()).toBe("console.log(1);");

            // 6. Tombstoning deployment immediately returns fixed 404 on both preview and alias
            store.tombstoneDeployment(writer, { deploymentId });
            const afterTombstone = await handler(
                new Request(`http://${hostname}/`, { headers: { host: hostname } }),
            );
            expect(afterTombstone.status).toBe(404);
            expect(afterTombstone.headers.get("x-launchpad-deployment")).toBeNull();
            const aliasedAfterTombstone = await handler(
                new Request(`http://${aliasHost}/`, { headers: { host: aliasHost } }),
            );
            expect(aliasedAfterTombstone.status).toBe(404);
        } finally {
            store.close();
        }
    });
});
