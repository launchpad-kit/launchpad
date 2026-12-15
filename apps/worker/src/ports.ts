import { createRouterControlClient } from "@launchpad-kit/alias-router/control-client";
import type { DeploymentManifest } from "@launchpad-kit/contracts";
import {
    assertPrivateControlUrl,
    readRouterCredential,
    type AppRoutingConfig,
} from "@launchpad-kit/services";
import { DeploymentEffectNotStarted } from "./deployment-errors";
import type { DeploymentRunnerPorts } from "./deployment-runner";
import type { RuntimeDeployerRegistry } from "./runtime-deployer";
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

export interface PortsDeps {
    deployers: RuntimeDeployerRegistry;
    router: RouterControlSettings;
    controlTimeoutMs?: number;
    probe: ProbeConfig;
}

export function createDeployPorts(deps: PortsDeps): DeploymentRunnerPorts {
    return {
        async prepare(context, signal): Promise<DeploymentManifest> {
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
