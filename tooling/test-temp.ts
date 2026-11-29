// Scratch directories for tests and the code they exercise. A bare `mkdtempSync` leaves one
// directory per run in the system temporary directory: the release specs alone had accumulated
// thousands of `guard-*` and `publish-*` entries. Tests create them through this helper and remove
// them with `removeTempDirs` in an `afterAll` hook, so a passing, failing or timed-out test all
// clean up. (Bun's test runner does not emit the process `exit` event, and a hook registered in a
// shared module binds to the first test file that imports it, so each file registers its own
// `afterAll(removeTempDirs)`.) A test that needs the space back sooner may remove a directory
// itself; removing it twice is harmless.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const created: string[] = [];

/** Creates a scratch directory under the system temporary directory. */
export function tempDir(prefix: string): string {
    const directory = mkdtempSync(path.join(tmpdir(), prefix));
    created.push(directory);
    return directory;
}

/** Removes every directory this file created. Call it from `afterAll`. */
export function removeTempDirs(): void {
    for (const directory of created.splice(0)) {
        rmSync(directory, { recursive: true, force: true });
    }
}
