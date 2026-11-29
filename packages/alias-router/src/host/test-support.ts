import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { initializeRouterState, openRouterState, type RouterStore } from "../store";

export interface HostFixture {
    store: RouterStore;
    options: { instanceId: string; appsDomain: string };
    credentials: { instanceId: string; epoch: string; token: string };
    headers: Record<string, string>;
    cleanup: () => void;
}

// Every fixture directory is also removed when the test process exits, so a test that forgets
// `cleanup()` (or fails before it runs) does not leave a store behind in the temporary directory.
const directories: string[] = [];
process.on("exit", () => {
    for (const directory of directories.splice(0)) {
        try {
            rmSync(directory, { recursive: true, force: true });
        } catch {
            // The process is exiting; a directory that will not go cannot fail the run.
        }
    }
});

// A real, private, temporary store: the same files and SQLite engine as production.
export function hostFixture(): HostFixture {
    const directory = mkdtempSync(path.join(realpathSync(tmpdir()), "launchpad-router-host-"));
    directories.push(directory);
    chmodSync(directory, 0o700);
    const file = path.join(directory, "routes.sqlite");
    const options = { instanceId: randomUUID(), appsDomain: "sites.example.net" };
    const initial = { epoch: randomUUID(), token: randomBytes(32).toString("hex") };
    initializeRouterState(file, options, initial);
    const store = openRouterState(file, options);
    const credentials = { ...initial, instanceId: options.instanceId };
    return {
        store,
        options,
        credentials,
        headers: {
            authorization: `Bearer ${initial.token}`,
            "x-launchpad-instance": options.instanceId,
            "x-launchpad-epoch": initial.epoch,
            "content-type": "application/json",
        },
        cleanup: () => {
            try {
                store.close();
            } finally {
                // The directory goes even when closing the store throws; otherwise the fixture
                // would stay behind in the temporary directory.
                rmSync(directory, { recursive: true, force: true });
            }
        },
    };
}
