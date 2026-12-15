import { RouterControlError } from "@launchpad-kit/alias-router/control-client";
import type { DeploymentManifest } from "@launchpad-kit/contracts";
import { AuthorityLost, createLeaseGuard } from "./lease-guard";

export type RunnerDeletionStep = "unpublish" | "remove-units";
type Outcome = "retry" | "reconciliation-needed";

export interface DeletionStepStore {
    begin(step: RunnerDeletionStep): Promise<unknown | null>;
    complete(step: RunnerDeletionStep): Promise<unknown | null>;
    stop(step: RunnerDeletionStep, outcome: Outcome): Promise<unknown | null>;
    renew(): Promise<Date | null>;
}

export interface DeletionRunnerPorts {
    unpublish(deploymentId: string, signal: AbortSignal): Promise<void>;
    removeUnits(context: DeletionContext, signal: AbortSignal): Promise<void>;
}

export interface DeletionContext {
    deploymentId: string;
    appName: string;
    manifest: DeploymentManifest | null;
}

function neverSent(error: unknown) {
    return (
        error instanceof RouterControlError &&
        (error.kind === "not-sent" || error.kind === "rejected")
    );
}

export async function runDeletion(
    context: DeletionContext,
    resume: { stepDone: RunnerDeletionStep | null },
    store: DeletionStepStore,
    ports: DeletionRunnerPorts,
    shutdown: AbortSignal,
): Promise<"succeeded" | Outcome | "authority-lost"> {
    const guard = createLeaseGuard(() => store.renew(), shutdown);
    const { signal, dispatch } = guard;

    async function stop(step: RunnerDeletionStep, outcome: Outcome) {
        return (await store.stop(step, outcome)) ? outcome : "authority-lost";
    }

    try {
        if (resume.stepDone === null) {
            if (signal.aborted || !(await store.begin("unpublish"))) return "authority-lost";
            try {
                await dispatch((effect) => ports.unpublish(context.deploymentId, effect));
            } catch (error) {
                if (error instanceof AuthorityLost || signal.aborted) return "authority-lost";
                return stop("unpublish", neverSent(error) ? "retry" : "reconciliation-needed");
            }
            if (!(await store.complete("unpublish"))) return "authority-lost";
        }

        if (signal.aborted || !(await store.begin("remove-units"))) return "authority-lost";
        try {
            await dispatch((effect) => ports.removeUnits(context, effect));
        } catch (error) {
            if (error instanceof AuthorityLost || signal.aborted) return "authority-lost";
            // Unit removal (BlobStore prefix deletion) is idempotent and safe to retry.
            return stop("remove-units", "retry");
        }
        return (await store.complete("remove-units")) ? "succeeded" : "authority-lost";
    } finally {
        await guard.close();
    }
}
