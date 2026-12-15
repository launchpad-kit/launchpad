import { describe, expect, it } from "vitest";
import {
    containerNameFor,
    createContainerDeployer,
    createDockerEngineDeployClient,
    isDigestPinnedImage,
} from "./container-deployer";
import { DeploymentEffectNotStarted } from "./deployment-errors";

const PINNED = `ghcr.io/example/jobs:1.0.0@sha256:${"b".repeat(64)}`;

describe("ContainerDeployer", () => {
    it("enforces digest-pinned images and produces collision-free container names", async () => {
        expect(isDigestPinnedImage(PINNED)).toBe(true);
        expect(isDigestPinnedImage("ghcr.io/example/jobs:latest")).toBe(false);

        const id = "11111111-2222-4333-8444-555555555555";
        expect(containerNameFor(id, `${"a".repeat(47)}b`)).not.toBe(
            containerNameFor(id, `${"a".repeat(47)}c`),
        );

        const deployer = createContainerDeployer({
            engine: createDockerEngineDeployClient({
                fetch: (async () => {
                    throw new Error("should not be called");
                }) as unknown as typeof globalThis.fetch,
            }),
            network: "launchpad-apps",
        });

        await expect(
            deployer.prepare(
                { name: "jobs", spec: { image: "nginx:latest" } },
                {
                    deploymentId: id,
                    appName: "lp-abc1234567",
                    hostname: "demo-1234567890-deploy.sites.example.net",
                    spa: false,
                    storageKey: "",
                },
                new AbortController().signal,
            ),
        ).rejects.toThrow(DeploymentEffectNotStarted);
    });

    it("creates hardened scale-to-zero containers (stopped), starts always-on containers, inspects, and removes", async () => {
        const containers = new Map<
            string,
            { payload: Record<string, unknown>; running: boolean }
        >();
        const fakeFetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
            const url = new URL(input.toString());
            if (init?.method === "POST" && url.pathname === "/v1.45/containers/create") {
                const name = url.searchParams.get("name")!;
                containers.set(name, {
                    payload: JSON.parse(String(init.body)),
                    running: false,
                });
                return new Response(JSON.stringify({ Id: name }), { status: 201 });
            }
            const startMatch = /^\/v1\.45\/containers\/([^/]+)\/start$/.exec(url.pathname);
            if (init?.method === "POST" && startMatch) {
                const c = containers.get(decodeURIComponent(startMatch[1]!));
                if (!c) return new Response(null, { status: 404 });
                c.running = true;
                return new Response(null, { status: 204 });
            }
            const jsonMatch = /^\/v1\.45\/containers\/([^/]+)\/json$/.exec(url.pathname);
            if (init?.method === "GET" && jsonMatch) {
                const c = containers.get(decodeURIComponent(jsonMatch[1]!));
                if (!c) return new Response(null, { status: 404 });
                return Response.json({ State: { Running: c.running } });
            }
            const delMatch = /^\/v1\.45\/containers\/([^/]+)$/.exec(url.pathname);
            if (init?.method === "DELETE" && delMatch) {
                containers.delete(decodeURIComponent(delMatch[1]!));
                return new Response(null, { status: 204 });
            }
            return new Response(null, { status: 404 });
        }) as typeof globalThis.fetch;

        const engine = createDockerEngineDeployClient({ fetch: fakeFetch });
        const deployer = createContainerDeployer({
            engine,
            network: "launchpad-apps",
            readUnitEnv: async () => ({ DB_URL: "postgres://secret" }),
        });

        const deploymentId = "11111111-2222-4333-8444-555555555555";
        const ctx = {
            deploymentId,
            appName: "lp-abc1234567",
            hostname: "demo-1234567890-deploy.sites.example.net",
            spa: false,
            storageKey: "",
        };

        // scale: "zero" -> created hardened, NOT started until first request
        const zeroTarget = await deployer.prepare(
            { name: "jobs", spec: { image: PINNED, port: 8080, scale: "zero", memoryMb: 128 } },
            ctx,
            new AbortController().signal,
        );
        const zeroRecord = containers.get(zeroTarget.containerName)!;
        expect(zeroRecord.running).toBe(false);
        expect(zeroRecord.payload.Env).toEqual(["DB_URL=postgres://secret"]);
        expect(zeroRecord.payload.HostConfig).toMatchObject({
            Memory: 128 * 1024 * 1024,
            CapDrop: ["ALL"],
            SecurityOpt: ["no-new-privileges:true"],
            ReadonlyRootfs: true,
            NetworkMode: "launchpad-apps",
        });
        expect(await deployer.inspect(zeroTarget, new AbortController().signal)).toBe("present");

        // scale: "always" -> created and immediately started
        const alwaysTarget = await deployer.prepare(
            { name: "realtime", spec: { image: PINNED, port: 8081, scale: "always" } },
            ctx,
            new AbortController().signal,
        );
        expect(containers.get(alwaysTarget.containerName)!.running).toBe(true);

        // Remove cleans up both cleanly
        await deployer.remove(zeroTarget, { deploymentId }, new AbortController().signal);
        await deployer.remove(alwaysTarget, { deploymentId }, new AbortController().signal);
        expect(await deployer.inspect(zeroTarget, new AbortController().signal)).toBe("missing");
        expect(await deployer.inspect(alwaysTarget, new AbortController().signal)).toBe("missing");
    });

    it("pulls an uncached digest-pinned image on 404 before retrying container creation", async () => {
        const cachedImages = new Set<string>();
        const calls: string[] = [];
        const engine = createDockerEngineDeployClient({
            fetch: (async (input: URL | RequestInfo, init?: RequestInit) => {
                const url = new URL(input.toString());
                calls.push(`${init?.method} ${url.pathname}${url.search}`);
                if (url.pathname === "/v1.45/containers/create") {
                    const body = JSON.parse(String(init?.body)) as { Image: string };
                    if (!cachedImages.has(body.Image)) {
                        return new Response("No such image", { status: 404 });
                    }
                    return Response.json({ Id: "created" }, { status: 201 });
                }
                if (url.pathname === "/v1.45/images/create") {
                    cachedImages.add(url.searchParams.get("fromImage")!);
                    return new Response('{"status":"Downloaded"}\n', { status: 200 });
                }
                return new Response(null, { status: 404 });
            }) as typeof globalThis.fetch,
        });

        await engine.createContainer(
            {
                name: "lp-c-pull-test",
                image: PINNED,
                port: 8080,
                env: {},
                network: "launchpad-apps",
                memoryBytes: 64 * 1024 * 1024,
                nanoCpus: 500_000_000,
                pidsLimit: 256,
                readonlyRootfs: true,
            },
            new AbortController().signal,
        );

        expect(calls).toEqual([
            "POST /v1.45/containers/create?name=lp-c-pull-test",
            `POST /v1.45/images/create?fromImage=${encodeURIComponent(PINNED)}`,
            "POST /v1.45/containers/create?name=lp-c-pull-test",
        ]);
    });
});
