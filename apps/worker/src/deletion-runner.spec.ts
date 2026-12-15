import { RouterControlError } from "@launchpad-kit/alias-router/control-client";
import { describe, expect, it, vi } from "vitest";
import {
    runDeletion,
    type DeletionContext,
    type DeletionRunnerPorts,
    type DeletionStepStore,
} from "./deletion-runner";

const context: DeletionContext = {
    deploymentId: "11111111-2222-4333-8444-555555555555",
    appName: "lp-abc1234567",
    manifest: null,
};

function makeHarness() {
    const events: string[] = [];
    const store: DeletionStepStore = {
        begin: vi.fn(async (step) => (events.push(`begin:${step}`), {})),
        complete: vi.fn(async (step) => (events.push(`complete:${step}`), {})),
        stop: vi.fn(async (step, outcome) => (events.push(`stop:${step}:${outcome}`), {})),
        renew: vi.fn(async () => new Date(Date.now() + 60_000)),
    };
    const ports: DeletionRunnerPorts = {
        unpublish: vi.fn(async () => {}),
        removeUnits: vi.fn(async () => {}),
    };
    return { events, store, ports };
}

describe("runDeletion", () => {
    it("runs unpublish -> remove-units", async () => {
        const { events, store, ports } = makeHarness();
        expect(
            await runDeletion(
                context,
                { stepDone: null },
                store,
                ports,
                new AbortController().signal,
            ),
        ).toBe("succeeded");
        expect(events).toEqual([
            "begin:unpublish",
            "complete:unpublish",
            "begin:remove-units",
            "complete:remove-units",
        ]);
    });

    it("retries unpublish when rejected/not-sent, holds when uncertain", async () => {
        const h1 = makeHarness();
        h1.ports.unpublish = vi.fn(async () => {
            throw new RouterControlError("not-sent");
        });
        expect(
            await runDeletion(
                context,
                { stepDone: null },
                h1.store,
                h1.ports,
                new AbortController().signal,
            ),
        ).toBe("retry");

        const h2 = makeHarness();
        h2.ports.unpublish = vi.fn(async () => {
            throw new RouterControlError("uncertain");
        });
        expect(
            await runDeletion(
                context,
                { stepDone: null },
                h2.store,
                h2.ports,
                new AbortController().signal,
            ),
        ).toBe("reconciliation-needed");
    });

    it("retries remove-units on transient error", async () => {
        const { store, ports } = makeHarness();
        ports.removeUnits = vi.fn(async () => {
            throw new Error("disk busy");
        });
        expect(
            await runDeletion(
                context,
                { stepDone: "unpublish" },
                store,
                ports,
                new AbortController().signal,
            ),
        ).toBe("retry");
    });
});
