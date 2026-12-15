import { contentTypeForPath, type BlobStore } from "@launchpad-kit/blob-store";
import type { StaticUnitTarget, UnitTarget } from "@launchpad-kit/contracts";
import { resolveArtifactPath, type ArchiveLimits } from "@launchpad-kit/services";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { DeploymentEffectNotStarted } from "./deployment-errors";
import { extractSite } from "./extract";
import type { DeployContext } from "./types";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function compactId(deploymentId: string): string {
    if (!UUID.test(deploymentId)) {
        throw new Error("Deployment id must be a lowercase UUID.");
    }
    return deploymentId.replaceAll("-", "");
}

export function staticPrefixFor(deploymentId: string, unitName?: string): string {
    if (!unitName) {
        return `sites/${compactId(deploymentId)}/`;
    }
    return `sites/${compactId(deploymentId)}/units/${unitName}/`;
}

export interface RuntimeDeployer<TSpec = unknown, TTarget extends UnitTarget = UnitTarget> {
    readonly runtime: TTarget["runtime"] | string;
    prepare(
        unit: { name: string; spec: TSpec; storageKey?: string; multiUnit?: boolean },
        ctx: DeployContext,
        signal: AbortSignal,
    ): Promise<TTarget>;
    remove(target: TTarget, ctx: { deploymentId: string }, signal: AbortSignal): Promise<void>;
    inspect(target: TTarget, signal: AbortSignal): Promise<"present" | "missing">;
}

export class RuntimeDeployerRegistry {
    readonly #deployers = new Map<string, RuntimeDeployer>();

    register<TSpec, TTarget extends UnitTarget>(deployer: RuntimeDeployer<TSpec, TTarget>): this {
        this.#deployers.set(deployer.runtime, deployer as unknown as RuntimeDeployer);
        return this;
    }

    get(runtime: string): RuntimeDeployer | undefined {
        return this.#deployers.get(runtime);
    }

    has(runtime: string): boolean {
        return this.#deployers.has(runtime);
    }
}

export interface StaticDeployerDeps {
    dataDir: string;
    limits: ArchiveLimits;
    blobStore: BlobStore;
}

export interface StaticUnitSpec {
    spa: boolean;
}

export function createStaticDeployer(
    deps: StaticDeployerDeps,
): RuntimeDeployer<StaticUnitSpec, StaticUnitTarget> {
    return {
        runtime: "static",

        async prepare(unit, ctx, signal) {
            signal.throwIfAborted();
            if (!unit.storageKey) {
                throw new DeploymentEffectNotStarted("Static unit has no artifact storage key.");
            }
            let archivePath: string;
            try {
                archivePath = resolveArtifactPath(deps.dataDir, unit.storageKey);
            } catch (cause) {
                throw new DeploymentEffectNotStarted("Invalid artifact storage key.", { cause });
            }
            const scratchRoot = path.join(deps.dataDir, "tmp");
            await fs.mkdir(scratchRoot, { recursive: true, mode: 0o750 });
            const workDir = path.join(scratchRoot, `extract-${randomUUID()}`);
            try {
                try {
                    await extractSite(archivePath, workDir, deps.limits);
                } catch (cause) {
                    throw new DeploymentEffectNotStarted("Archive extraction failed.", { cause });
                }
                signal.throwIfAborted();
                const prefix = unit.multiUnit
                    ? staticPrefixFor(ctx.deploymentId, unit.name)
                    : staticPrefixFor(ctx.deploymentId);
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
                return {
                    runtime: "static",
                    prefix,
                    spa: unit.spec.spa,
                };
            } finally {
                await fs.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
            }
        },

        async remove(target, _ctx, signal) {
            signal.throwIfAborted();
            await deps.blobStore.deletePrefix(target.prefix, signal);
        },

        async inspect(target, signal) {
            signal.throwIfAborted();
            return (await deps.blobStore.hasPrefix(target.prefix, signal)) ? "present" : "missing";
        },
    };
}
