import { createRouterControlClient } from "@launchpad-kit/alias-router/control-client";
import type { DeploymentManifest, UnitTarget } from "@launchpad-kit/contracts";
import {
    assertPrivateControlUrl,
    readRouterCredential,
    type AppRoutingConfig,
} from "@launchpad-kit/services";
import { DeploymentEffectNotStarted } from "./deployment-errors";
import type { DeploymentRunnerPorts } from "./deployment-runner";
import type { RuntimeDeployer, RuntimeDeployerRegistry } from "./runtime-deployer";
import { probe, type ProbeConfig } from "./verify";

export type RouterControlSettings = Pick<
    AppRoutingConfig,
    | "aliasControlUrl"
    | "aliasControlCaFile"
    | "aliasInstanceId"
    | "aliasControlTokenFile"
    | "aliasRouterEpochFile"
>;

export function openRouterControlClient(
    settings: RouterControlSettings,
    controlTimeoutMs?: number,
) {
    const base = assertPrivateControlUrl(settings.aliasControlUrl, "LAUNCHPAD_ALIAS_CONTROL_URL");
    return createRouterControlClient({
        baseUrl: base,
        caFile: settings.aliasControlCaFile,
        ...(controlTimeoutMs === undefined ? {} : { timeoutMs: controlTimeoutMs }),
        credentials: {
            instanceId: settings.aliasInstanceId,
            epoch: readRouterCredential(settings.aliasRouterEpochFile, false),
            token: readRouterCredential(settings.aliasControlTokenFile, true),
        },
    });
}

export interface PersistedUnitRow {
    name: string;
    runtime: string;
    spec: unknown;
    storageKey?: string;
}

export interface PortsDeps {
    deployers: RuntimeDeployerRegistry;
    router: RouterControlSettings;
    controlTimeoutMs?: number;
    probe: ProbeConfig;
    /** Optional loader for persisted multi-unit rows (`deployment_unit`); falls back to single static `web` unit. */
    loadUnits?: (deploymentId: string) => Promise<PersistedUnitRow[]>;
}

function parseJsonb(value: unknown): unknown {
    if (typeof value !== "string") return value;
    try {
        return JSON.parse(value);
    } catch {
        return value;
    }
}

export function createDeployPorts(deps: PortsDeps): DeploymentRunnerPorts {
    return {
        async prepare(context, signal): Promise<DeploymentManifest> {
            const persisted = deps.loadUnits ? await deps.loadUnits(context.deploymentId) : [];
            if (persisted.length > 0) {
                const sorted = [...persisted].sort((a, b) => a.name.localeCompare(b.name));
                const units: DeploymentManifest["units"] = {};
                const routes: DeploymentManifest["routes"] = [];
                const prepared: Array<{ deployer: RuntimeDeployer; target: UnitTarget }> = [];
                try {
                    for (const row of sorted) {
                        const deployer = deps.deployers.get(row.runtime);
                        if (!deployer) {
                            throw new DeploymentEffectNotStarted(
                                `Runtime deployer "${row.runtime}" is not registered.`,
                            );
                        }
                        const target = await deployer.prepare(
                            {
                                name: row.name,
                                spec: parseJsonb(row.spec),
                                storageKey: row.storageKey,
                                multiUnit: true,
                            },
                            context,
                            signal,
                        );
                        prepared.push({ deployer, target });
                        units[row.name] = target;
                    }
                } catch (error) {
                    if (prepared.length === 0) throw error;
                    let rollbackFailed = false;
                    for (let i = prepared.length - 1; i >= 0; i--) {
                        const item = prepared[i]!;
                        try {
                            await item.deployer.remove(
                                item.target,
                                { deploymentId: context.deploymentId },
                                AbortSignal.timeout(15_000),
                            );
                        } catch {
                            rollbackFailed = true;
                        }
                    }
                    if (rollbackFailed) {
                        throw new Error(
                            "Multi-unit preparation rollback could not be confirmed; reconciliation required.",
                            { cause: error },
                        );
                    }
                    throw error;
                }
                // Default route ordering for persisted units: prefix rules for non-static units, fallback to static or first unit.
                const fallbackUnit =
                    sorted.find((u) => u.runtime === "static")?.name ?? sorted[0]!.name;
                for (const row of sorted) {
                    if (row.name !== fallbackUnit) {
                        routes.push({
                            type: "prefix",
                            path: `/${row.name}`,
                            unit: row.name,
                            stripPrefix: true,
                        });
                    }
                }
                routes.push({ type: "fallback", unit: fallbackUnit });
                return {
                    version: 1,
                    deploymentId: context.deploymentId,
                    hostname: context.hostname,
                    units,
                    routes,
                };
            }

            const deployer = deps.deployers.get("static");
            if (!deployer) {
                throw new DeploymentEffectNotStarted("Static runtime deployer is not registered.");
            }
            const target = await deployer.prepare(
                { name: "web", spec: { spa: context.spa }, storageKey: context.storageKey },
                context,
                signal,
            );
            return {
                version: 1,
                deploymentId: context.deploymentId,
                hostname: context.hostname,
                units: { web: target },
                routes: [{ type: "fallback", unit: "web" }],
            };
        },

        async publish(manifest, signal) {
            const client = openRouterControlClient(deps.router, deps.controlTimeoutMs);
            await client.registerDeployment(
                {
                    deploymentId: manifest.deploymentId,
                    hostname: manifest.hostname,
                    manifest,
                },
                signal,
            );
        },

        verify(context, signal) {
            return probe(
                { hostname: context.hostname, deploymentId: context.deploymentId },
                deps.probe,
                signal,
            );
        },
    };
}
