import type { DeletionRunnerPorts } from "./deletion-runner";
import { openRouterControlClient, type RouterControlSettings } from "./ports";
import { staticPrefixFor, type RuntimeDeployerRegistry } from "./runtime-deployer";

export interface LifecyclePortsDeps {
    deployers: RuntimeDeployerRegistry;
    router: RouterControlSettings;
    controlTimeoutMs?: number;
}

export function createLifecyclePorts(deps: LifecyclePortsDeps): DeletionRunnerPorts {
    return {
        async unpublish(deploymentId, signal) {
            const client = openRouterControlClient(deps.router, deps.controlTimeoutMs);
            await client.tombstoneDeployment(deploymentId, signal);
        },

        async removeUnits(context, signal) {
            signal.throwIfAborted();
            if (context.manifest) {
                for (const target of Object.values(context.manifest.units)) {
                    const deployer = deps.deployers.get(target.runtime);
                    if (deployer) {
                        await deployer.remove(
                            target,
                            { deploymentId: context.deploymentId },
                            signal,
                        );
                    }
                }
                return;
            }
            // Fallback for failed deployments that never completed `prepare`.
            const staticDeployer = deps.deployers.get("static");
            if (staticDeployer) {
                await staticDeployer.remove(
                    {
                        runtime: "static",
                        prefix: staticPrefixFor(context.deploymentId),
                        spa: false,
                    },
                    { deploymentId: context.deploymentId },
                    signal,
                );
            }
        },
    };
}
