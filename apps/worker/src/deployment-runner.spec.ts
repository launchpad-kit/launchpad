import { RouterControlError } from "@launchpad-kit/alias-router/control-client";
import type { DeploymentManifest } from "@launchpad-kit/contracts";
import { describe, expect, it, vi } from "vitest";
import { DeploymentEffectNotStarted } from "./deployment-errors";
import {
    runDeployment,
    type DeploymentRunnerPorts,
    type DeploymentStepStore,
} from "./deployment-runner";
import type { DeployContext } from "./types";

const context: DeployContext = {
    deploymentId: "11111111-2222-4333-8444-555555555555",
    appName: "lp-abc1234567",
    hostname: "demo-1234567890-deploy.sites.example.net",
    spa: true,
    storageKey: "a/b.tar.gz",
};

const manifest: DeploymentManifest = {
    version: 1,
    deploymentId: context.deploymentId,
    hostname: context.hostname,
    units: {
        web: { runtime: "static", prefix: "sites/11111111222243338444555555555555/", spa: true },
    },
    routes: [{ type: "fallback", unit: "web" }],
};

function makeHarness() {
    const events: string[] = [];
    const store: DeploymentStepStore = {
        begin: vi.fn(async (step) => (events.push(`begin:${step}`), {})),
        complete: vi.fn(async (c) => (events.push(`complete:${c.step}`), {})),
        stop: vi.fn(async (step, outcome) => (events.push(`stop:${step}:${outcome}`), {})),
        renew: vi.fn(async () => new Date(Date.now() + 60_000)),
    };
    const ports: DeploymentRunnerPorts = {
        prepare: vi.fn(async () => manifest),
        publish: vi.fn(async () => {}),
        verify: vi.fn(async () => {}),
    };
    return { events, store, ports };
}

describe("runDeployment", () => {
    it("runs prepare -> publish -> verify in order", async () => {
        const { events, store, ports } = makeHarness();
        const result = await runDeployment(
            context,
            { stepDone: null, manifest: null },
            store,
            ports,
            new AbortController().signal,
        );
        expect(result).toBe("succeeded");
        expect(events).toEqual([
            "begin:prepare",
            "complete:prepare",
            "begin:publish",
            "complete:publish",
            "begin:verify",
            "complete:verify",
        ]);
    });

    it("resumes after prepare using the recorded manifest", async () => {
        const { events, store, ports } = makeHarness();
        const result = await runDeployment(
            context,
            { stepDone: "prepare", manifest },
            store,
            ports,
            new AbortController().signal,
        );
        expect(result).toBe("succeeded");
        expect(ports.prepare).not.toHaveBeenCalled();
        expect(events).toEqual([
            "begin:publish",
            "complete:publish",
            "begin:verify",
            "complete:verify",
        ]);
    });

    it("marks failed when prepare throws DeploymentEffectNotStarted or publish is rejected", async () => {
        const h1 = makeHarness();
        h1.ports.prepare = vi.fn(async () => {
            throw new DeploymentEffectNotStarted("bad archive");
        });
        expect(
            await runDeployment(
                context,
                { stepDone: null, manifest: null },
                h1.store,
                h1.ports,
                new AbortController().signal,
            ),
        ).toBe("failed");

        const h2 = makeHarness();
        h2.ports.publish = vi.fn(async () => {
            throw new RouterControlError("rejected");
        });
        expect(
            await runDeployment(
                context,
                { stepDone: "prepare", manifest },
                h2.store,
                h2.ports,
                new AbortController().signal,
            ),
        ).toBe("failed");
    });

    it("marks reconciliation-needed when publish outcome is uncertain", async () => {
        const { store, ports } = makeHarness();
        ports.publish = vi.fn(async () => {
            throw new RouterControlError("uncertain");
        });
        expect(
            await runDeployment(
                context,
                { stepDone: "prepare", manifest },
                store,
                ports,
                new AbortController().signal,
            ),
        ).toBe("reconciliation-needed");
    });

    it("marks failed when verify fails (read-only)", async () => {
        const { store, ports } = makeHarness();
        ports.verify = vi.fn(async () => {
            throw new Error("timeout");
        });
        expect(
            await runDeployment(
                context,
                { stepDone: "publish", manifest },
                store,
                ports,
                new AbortController().signal,
            ),
        ).toBe("failed");
    });
});
