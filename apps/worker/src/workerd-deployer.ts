import { contentTypeForPath, type BlobStore } from "@launchpad-kit/blob-store";
import type { WorkerdUnitTarget } from "@launchpad-kit/contracts";
import { resolveArtifactPath, validateArchive, type ArchiveLimits } from "@launchpad-kit/services";
import { createHash, randomUUID } from "node:crypto";
import { promises as fs, readFileSync } from "node:fs";
import path from "node:path";
import { extract } from "tar";
import { DeploymentEffectNotStarted } from "./deployment-errors";
import { compactId, type RuntimeDeployer } from "./runtime-deployer";

export interface WorkerdControlClient {
    putWorker(
        workerId: string,
        config: {
            bundleKey: string;
            compatibilityDate: string;
            entrypoint: string;
            env: Record<string, string>;
        },
        signal: AbortSignal,
    ): Promise<void>;
    deleteWorker(workerId: string, signal: AbortSignal): Promise<void>;
    hasWorker(workerId: string, signal: AbortSignal): Promise<boolean>;
}

export interface WorkerdControlClientOptions {
    baseUrl: URL;
    tokenFile?: string;
    timeoutMs?: number;
    fetch?: typeof globalThis.fetch;
}

export function createWorkerdControlClient(
    options: WorkerdControlClientOptions,
): WorkerdControlClient {
    const send = options.fetch ?? globalThis.fetch;
    const timeoutMs = options.timeoutMs ?? 15_000;
    const base = new URL(options.baseUrl.toString());
    base.pathname = `${base.pathname.replace(/\/+$/, "")}/`;

    function headers(hasBody: boolean): Headers {
        const h = new Headers();
        if (hasBody) h.set("content-type", "application/json");
        if (options.tokenFile) {
            const token = readFileSync(options.tokenFile, "utf8").trim();
            if (token) h.set("authorization", `Bearer ${token}`);
        }
        return h;
    }

    return {
        async putWorker(workerId, config, signal) {
            const reqSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
            const res = await send(new URL(`v1/workers/${encodeURIComponent(workerId)}`, base), {
                method: "PUT",
                headers: headers(true),
                body: JSON.stringify(config),
                signal: reqSignal,
            });
            if (!res.ok) throw new Error(`workerd register failed (${res.status}).`);
        },

        async deleteWorker(workerId, signal) {
            const reqSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
            const res = await send(new URL(`v1/workers/${encodeURIComponent(workerId)}`, base), {
                method: "DELETE",
                headers: headers(false),
                signal: reqSignal,
            });
            if (res.status === 404 || res.ok) return;
            throw new Error(`workerd delete failed (${res.status}).`);
        },

        async hasWorker(workerId, signal) {
            const reqSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
            const res = await send(new URL(`v1/workers/${encodeURIComponent(workerId)}`, base), {
                method: "GET",
                headers: headers(false),
                signal: reqSignal,
            });
            if (res.status === 404) return false;
            if (!res.ok) throw new Error(`workerd inspect failed (${res.status}).`);
            return true;
        },
    };
}

export interface WorkerdUnitSpec {
    entrypoint?: string;
    compatibilityDate?: string;
}

export interface WorkerdDeployerDeps {
    dataDir: string;
    limits: ArchiveLimits;
    blobStore: BlobStore;
    workerd: WorkerdControlClient;
    readUnitEnv?: (deploymentId: string, unitName: string) => Promise<Record<string, string>>;
}

export function workerdWorkerId(deploymentId: string, unitName: string): string {
    const hash = createHash("sha256")
        .update(`${deploymentId}:${unitName}`)
        .digest("hex")
        .slice(0, 24);
    return `lp-${compactId(deploymentId).slice(0, 12)}-${hash}`;
}

export function workerdPrefixFor(deploymentId: string, unitName: string): string {
    return `workers/${compactId(deploymentId)}/${unitName}/`;
}

export function createWorkerdDeployer(
    deps: WorkerdDeployerDeps,
): RuntimeDeployer<WorkerdUnitSpec, WorkerdUnitTarget> {
    return {
        runtime: "workerd",

        async prepare(unit, ctx, signal) {
            signal.throwIfAborted();
            if (!unit.storageKey) {
                throw new DeploymentEffectNotStarted("Workerd unit has no artifact storage key.");
            }
            let archivePath: string;
            try {
                archivePath = resolveArtifactPath(deps.dataDir, unit.storageKey);
            } catch (cause) {
                throw new DeploymentEffectNotStarted("Invalid artifact storage key.", { cause });
            }

            const entrypoint = unit.spec.entrypoint || "index.js";
            const compatibilityDate = unit.spec.compatibilityDate || "2026-12-01";
            const scratchRoot = path.join(deps.dataDir, "tmp");
            await fs.mkdir(scratchRoot, { recursive: true, mode: 0o750 });
            const workDir = path.join(scratchRoot, `workerd-${randomUUID()}`);

            try {
                try {
                    await validateArchive(archivePath, deps.limits, { requireIndexHtml: false });
                    await fs.mkdir(workDir, { recursive: true, mode: 0o750 });
                    await extract({
                        file: archivePath,
                        cwd: workDir,
                        strict: true,
                        maxDecompressionRatio: Number.POSITIVE_INFINITY,
                        preservePaths: false,
                        noChmod: true,
                        filter: (_p, entry) => {
                            const type = (entry as { type?: string }).type;
                            return type === "File" || type === "OldFile" || type === "Directory";
                        },
                    });
                    const entryStat = await fs
                        .lstat(path.join(workDir, entrypoint))
                        .catch(() => undefined);
                    if (!entryStat?.isFile()) {
                        throw new Error(`Workerd bundle is missing entrypoint ${entrypoint}.`);
                    }
                } catch (cause) {
                    throw new DeploymentEffectNotStarted("Workerd bundle validation failed.", {
                        cause,
                    });
                }

                const prefix = workerdPrefixFor(ctx.deploymentId, unit.name);
                const uploadDir = async (dir: string, relBase: string): Promise<void> => {
                    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
                        signal.throwIfAborted();
                        const full = path.join(dir, entry.name);
                        const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
                        if (entry.isDirectory()) {
                            await uploadDir(full, rel);
                        } else if (entry.isFile()) {
                            const bytes = await fs.readFile(full);
                            await deps.blobStore.put(`${prefix}${rel}`, new Uint8Array(bytes), {
                                contentType: contentTypeForPath(rel),
                                signal,
                            });
                        }
                    }
                };
                await uploadDir(workDir, "");

                const bundleKey = `${prefix}${entrypoint}`;
                const workerId = workerdWorkerId(ctx.deploymentId, unit.name);
                const env = deps.readUnitEnv
                    ? await deps.readUnitEnv(ctx.deploymentId, unit.name)
                    : {};
                await deps.workerd.putWorker(
                    workerId,
                    { bundleKey, compatibilityDate, entrypoint, env },
                    signal,
                );
                return {
                    runtime: "workerd",
                    workerId,
                    bundleKey,
                    compatibilityDate,
                    entrypoint,
                };
            } finally {
                await fs.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
            }
        },

        async remove(target, _ctx, signal) {
            signal.throwIfAborted();
            await deps.workerd.deleteWorker(target.workerId, signal);
            // Delete the complete unit upload prefix (`workers/<compactId>/<unitName>/`),
            // even when `entrypoint` is nested (e.g. `lib/index.js`).
            const segments = target.bundleKey.split("/");
            if (segments.length >= 4 && segments[0] === "workers") {
                await deps.blobStore.deletePrefix(`${segments.slice(0, 3).join("/")}/`, signal);
            } else if (target.bundleKey.endsWith(`/${target.entrypoint}`)) {
                const prefix = target.bundleKey.slice(
                    0,
                    target.bundleKey.length - target.entrypoint.length,
                );
                await deps.blobStore.deletePrefix(prefix, signal);
            }
        },

        async inspect(target, signal) {
            signal.throwIfAborted();
            return (await deps.workerd.hasWorker(target.workerId, signal)) ? "present" : "missing";
        },
    };
}
