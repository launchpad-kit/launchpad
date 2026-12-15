import { RouterControlError } from "@launchpad-kit/alias-router/control-client";
import type { DeploymentManifest } from "@launchpad-kit/contracts";
import { DeploymentEffectNotStarted } from "./deployment-errors";
import { AuthorityLost, createLeaseGuard } from "./lease-guard";
import type { DeployContext } from "./types";

const steps = ["prepare", "publish", "verify"] as const;
export type RunnerDeploymentStep = (typeof steps)[number];
type Completion =
    | { step: "prepare"; manifest: DeploymentManifest }
    | { step: "publish" }
    | { step: "verify" };
type Failure = "failed" | "reconciliation-needed";

export interface DeploymentStepStore {
    begin(step: RunnerDeploymentStep): Promise<unknown | null>;
    complete(completion: Completion): Promise<unknown | null>;
    stop(step: RunnerDeploymentStep, outcome: Failure): Promise<unknown | null>;
    renew(): Promise<Date | null>;
}

export interface DeploymentRunnerPorts {
    prepare(context: DeployContext, signal: AbortSignal): Promise<DeploymentManifest>;
    publish(manifest: DeploymentManifest, signal: AbortSignal): Promise<void>;
    verify(context: DeployContext, signal: AbortSignal): Promise<void>;
}

function definitelyStopped(error: unknown) {
    return (
        error instanceof DeploymentEffectNotStarted ||
        (error instanceof RouterControlError &&
            (error.kind === "not-sent" || error.kind === "rejected"))
    );
}

export async function runDeployment(
    context: DeployContext,
    resume: { stepDone: RunnerDeploymentStep | null; manifest: DeploymentManifest | null },
    store: DeploymentStepStore,
    ports: DeploymentRunnerPorts,
    shutdown: AbortSignal,
): Promise<"succeeded" | Failure | "authority-lost"> {
    const guard = createLeaseGuard(() => store.renew(), shutdown);
    const { signal, dispatch } = guard;

    try {
        let manifest = resume.manifest;
        const remaining = steps.slice(
            resume.stepDone === null ? 0 : steps.indexOf(resume.stepDone) + 1,
        );
        if (!remaining.length) return "authority-lost";
        for (const step of remaining) {
            if (signal.aborted || !(await store.begin(step))) return "authority-lost";
            let completion: Completion;
            try {
                switch (step) {
                    case "prepare":
                        manifest = await dispatch((effect) => ports.prepare(context, effect));
                        completion = { step: "prepare", manifest };
                        break;
                    case "publish": {
                        if (!manifest) {
                            throw new DeploymentEffectNotStarted(
                                "The deployment has no recorded manifest.",
                            );
                        }
                        const prepared = manifest;
                        await dispatch((effect) => ports.publish(prepared, effect));
                        completion = { step: "publish" };
                        break;
                    }
                    case "verify":
                        await dispatch((effect) => ports.verify(context, effect));
                        completion = { step: "verify" };
                        break;
                }
            } catch (error) {
                if (error instanceof AuthorityLost || signal.aborted) return "authority-lost";
                const outcome =
                    step === "verify" || definitelyStopped(error)
                        ? "failed"
                        : "reconciliation-needed";
                return (await store.stop(step, outcome)) ? outcome : "authority-lost";
            }
            if (!(await store.complete(completion))) return "authority-lost";
        }
        return "succeeded";
    } finally {
        await guard.close();
    }
}
