import type { ContainerUnitTarget } from "@launchpad-kit/contracts";
import { createHash } from "node:crypto";
import { DeploymentEffectNotStarted } from "./deployment-errors";
import { compactId, type RuntimeDeployer } from "./runtime-deployer";

export interface DockerContainerSpec {
    name: string;
    image: string;
    port: number;
    env: Record<string, string>;
    network: string;
    memoryBytes: number;
    nanoCpus: number;
    pidsLimit: number;
    readonlyRootfs: boolean;
}

export interface DockerEngineDeployClient {
    createContainer(spec: DockerContainerSpec, signal: AbortSignal): Promise<void>;
    startContainer(name: string, signal: AbortSignal): Promise<void>;
    removeContainer(name: string, signal: AbortSignal): Promise<void>;
    hasContainer(name: string, signal: AbortSignal): Promise<boolean>;
}

export interface DockerEngineDeployClientOptions {
    socketPath?: string;
    baseUrl?: URL;
    fetch?: typeof globalThis.fetch;
}

const DIGEST_PINNED_IMAGE =
    /^(?:[a-z0-9.-]+(?::\d+)?\/)?[a-z0-9._/-]+(?:[:][A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}$/;

export function isDigestPinnedImage(image: string): boolean {
    return DIGEST_PINNED_IMAGE.test(image);
}

/**
 * Direct Docker/Podman Engine HTTP API deployment client (zero Docker CLI dependency).
 */
export function createDockerEngineDeployClient(
    options: DockerEngineDeployClientOptions,
): DockerEngineDeployClient {
    const send = options.fetch ?? globalThis.fetch;
    const base = options.baseUrl ?? new URL("http://localhost");

    function engineFetch(pathname: string, init: RequestInit): Promise<Response> {
        const url = new URL(base.toString());
        const [pathPart, queryPart] = pathname.split("?");
        url.pathname = `/v1.45${pathPart}`;
        url.search = queryPart ? `?${queryPart}` : "";
        const opts: RequestInit & { unix?: string } = { ...init };
        if (options.socketPath) opts.unix = options.socketPath;
        return send(url, opts);
    }

    return {
        async createContainer(spec, signal) {
            const payload = {
                Image: spec.image,
                Env: Object.entries(spec.env).map(([k, v]) => `${k}=${v}`),
                ExposedPorts: { [`${spec.port}/tcp`]: {} },
                Labels: {
                    "com.launchpad.managed": "true",
                    "com.launchpad.runtime": "container",
                },
                HostConfig: {
                    Memory: spec.memoryBytes,
                    NanoCpus: spec.nanoCpus,
                    PidsLimit: spec.pidsLimit,
                    CapDrop: ["ALL"],
                    SecurityOpt: ["no-new-privileges:true"],
                    ReadonlyRootfs: spec.readonlyRootfs,
                    NetworkMode: spec.network,
                },
            };
            const attemptCreate = () =>
                engineFetch(`/containers/create?name=${encodeURIComponent(spec.name)}`, {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify(payload),
                    signal,
                });
            let res = await attemptCreate();
            if (res.status === 404) {
                // Image is not in the local Engine cache yet: pull via /images/create and retry.
                const pull = await engineFetch(
                    `/images/create?fromImage=${encodeURIComponent(spec.image)}`,
                    { method: "POST", signal },
                );
                if (!pull.ok) {
                    throw new Error(`Docker image pull failed (${pull.status}).`);
                }
                // Drain the pull progress stream to wait until the image is fully pulled.
                await pull.text();
                res = await attemptCreate();
            }
            if (res.status === 201 || res.status === 409) return;
            throw new Error(`Docker container create failed (${res.status}).`);
        },

        async startContainer(name, signal) {
            const res = await engineFetch(`/containers/${encodeURIComponent(name)}/start`, {
                method: "POST",
                signal,
            });
            if (res.status === 204 || res.status === 304) return;
            throw new Error(`Docker container start failed (${res.status}).`);
        },

        async removeContainer(name, signal) {
            const res = await engineFetch(
                `/containers/${encodeURIComponent(name)}?force=true&v=true`,
                { method: "DELETE", signal },
            );
            if (res.status === 204 || res.status === 404) return;
            throw new Error(`Docker container remove failed (${res.status}).`);
        },

        async hasContainer(name, signal) {
            const res = await engineFetch(`/containers/${encodeURIComponent(name)}/json`, {
                method: "GET",
                signal,
            });
            if (res.status === 404) return false;
            if (!res.ok) throw new Error(`Docker container inspect failed (${res.status}).`);
            return true;
        },
    };
}

export interface ContainerUnitSpec {
    image: string;
    port?: number;
    scale?: "zero" | "always";
    idleTimeoutMs?: number;
    healthPath?: string;
    memoryMb?: number;
    cpus?: number;
    readonlyRootfs?: boolean;
}

export interface ContainerDeployerDeps {
    engine: DockerEngineDeployClient;
    network: string;
    readUnitEnv?: (deploymentId: string, unitName: string) => Promise<Record<string, string>>;
}

export function containerNameFor(deploymentId: string, unitName: string): string {
    const hash = createHash("sha256")
        .update(`${deploymentId}:${unitName}`)
        .digest("hex")
        .slice(0, 24);
    return `lp-c-${compactId(deploymentId).slice(0, 12)}-${hash}`;
}

export function createContainerDeployer(
    deps: ContainerDeployerDeps,
): RuntimeDeployer<ContainerUnitSpec, ContainerUnitTarget> {
    return {
        runtime: "container",

        async prepare(unit, ctx, signal) {
            signal.throwIfAborted();
            if (!isDigestPinnedImage(unit.spec.image)) {
                throw new DeploymentEffectNotStarted(
                    "Container unit image must be pinned by @sha256:<64-hex> digest.",
                );
            }
            const port = unit.spec.port ?? 8080;
            const scale = unit.spec.scale ?? "zero";
            const idleTimeoutMs = unit.spec.idleTimeoutMs ?? 300_000;
            const healthPath = unit.spec.healthPath ?? "/";
            const memoryBytes = (unit.spec.memoryMb ?? 256) * 1024 * 1024;
            const nanoCpus = Math.round((unit.spec.cpus ?? 0.5) * 1_000_000_000);
            const name = containerNameFor(ctx.deploymentId, unit.name);
            const env = deps.readUnitEnv ? await deps.readUnitEnv(ctx.deploymentId, unit.name) : {};

            await deps.engine.createContainer(
                {
                    name,
                    image: unit.spec.image,
                    port,
                    env,
                    network: deps.network,
                    memoryBytes,
                    nanoCpus,
                    pidsLimit: 256,
                    readonlyRootfs: unit.spec.readonlyRootfs ?? true,
                },
                signal,
            );
            if (scale === "always") {
                await deps.engine.startContainer(name, signal);
            }
            return {
                runtime: "container",
                containerName: name,
                image: unit.spec.image,
                port,
                scale,
                idleTimeoutMs,
                healthPath,
            };
        },

        async remove(target, _ctx, signal) {
            signal.throwIfAborted();
            await deps.engine.removeContainer(target.containerName, signal);
        },

        async inspect(target, signal) {
            signal.throwIfAborted();
            return (await deps.engine.hasContainer(target.containerName, signal))
                ? "present"
                : "missing";
        },
    };
}
