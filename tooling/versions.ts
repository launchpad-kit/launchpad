// One version for everything that ships together, kept in step by Hatsu's manifest sync.
//
// `core` (see hatsu.config.ts / hatsu.config.lock.json) is every workspace package and the root
// manifest except the shared tooling packages, which hatsu.config.ts registers one by one and
// which are versioned on their own. Nothing here tags, commits, pushes or publishes: `sync`
// rewrites manifests and refreshes the lockfile, and `check` reports disagreement.
//
//   bun tooling/versions.ts sync <package|core> <version>
//   bun tooling/versions.ts check                           (omni run check:versions)
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Command, CommanderError } from "@commander-js/extra-typings";
import { compareSemver } from "./semver-compare";

export { compareSemver };

export const CORE = "core";
// Internal build/test config packages that are never published or versioned as release lines.
const UNRELEASED = new Set(["packages/tsconfig", "packages/vite-config", "packages/vitest-config"]);
// Strict SemVer 2.0.0: no leading zeros, no empty identifiers.
const NUMERIC = "(?:0|[1-9]\\d*)";
const PRERELEASE = `(?:${NUMERIC}|\\d*[A-Za-z-][0-9A-Za-z-]*)`;
const SEMVER = new RegExp(
    `^${NUMERIC}\\.${NUMERIC}\\.${NUMERIC}(?:-${PRERELEASE}(?:\\.${PRERELEASE})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`,
);
// Matches the first top-level "version" line without reformatting the file.
const VERSION_LINE = /^(\s*"version":\s*)"[^"]*"/m;

interface LockGroup {
    versionSource?: string;
    trigger?: { from?: string; include?: string[] };
}

interface HatsuLock {
    config?: { versioning?: { groups?: Record<string, LockGroup> } };
}

export interface Workspace {
    name: string;
    // Relative to the repository root; "." for the root manifest.
    dir: string;
    version: string;
}

const readJson = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Record<string, any>;

function hatsuGroups(root: string): Record<string, LockGroup> {
    const lock = readJson(path.join(root, "hatsu.config.lock.json")) as HatsuLock;
    return lock.config?.versioning?.groups ?? {};
}

// Packages hatsu.config.ts versions on their own: every registered group except `core`.
export function independentPackages(root: string): Map<string, string> {
    const found = new Map<string, string>();
    for (const [name, entry] of Object.entries(hatsuGroups(root))) {
        if (name !== CORE && entry.versionSource) {
            found.set(name, path.posix.normalize(path.posix.dirname(entry.versionSource)));
        }
    }
    return found;
}

export function coreIncludes(root: string): string[] {
    return hatsuGroups(root)[CORE]?.trigger?.include ?? [];
}

// The root manifest and every workspace the root manifest's globs name (`dir/*` form).
export function workspaces(root: string): Workspace[] {
    const rootManifest = readJson(path.join(root, "package.json"));
    const found: Workspace[] = [
        { name: rootManifest.name, dir: ".", version: String(rootManifest.version ?? "") },
    ];
    for (const pattern of (rootManifest.workspaces ?? []) as string[]) {
        // Only `dir/*` is understood; anything else would be silently skipped, so refuse it.
        if (!/^[^*]+\/\*$/.test(pattern)) {
            throw new Error(`Unsupported workspace entry "${pattern}": use the dir/* form.`);
        }
        const parent = pattern.slice(0, -2);
        if (!existsSync(path.join(root, parent))) continue;
        for (const entry of readdirSync(path.join(root, parent), { withFileTypes: true })) {
            const manifest = path.join(root, parent, entry.name, "package.json");
            if (!entry.isDirectory() || !existsSync(manifest)) continue;
            const json = readJson(manifest);
            found.push({
                name: json.name,
                dir: path.posix.normalize(`${parent}/${entry.name}`),
                version: String(json.version ?? ""),
            });
        }
    }
    return found;
}

export function sharedWorkspaces(root: string): Workspace[] {
    const own = new Set(independentPackages(root).values());
    return workspaces(root).filter((w) => !own.has(w.dir) && !UNRELEASED.has(w.dir));
}

// Whether a `dir/**` include of hatsu.config.lock.json covers a workspace directory.
export function covered(includes: string[], dir: string): boolean {
    return includes.some((include) => {
        const prefix = include.replace(/\/\*\*$/, "");
        return include.endsWith("/**") && (dir === prefix || dir.startsWith(`${prefix}/`));
    });
}

export function checkVersions(root: string): string[] {
    const problems: string[] = [];
    const shared = sharedWorkspaces(root);
    const includes = coreIncludes(root);
    const expected = shared[0]?.version;
    for (const w of shared) {
        if (!SEMVER.test(w.version)) {
            problems.push(`${w.name} (${w.dir}): "${w.version}" is not a version`);
        } else if (w.version !== expected) {
            problems.push(`${w.name} (${w.dir}) is ${w.version}; the root is ${expected}`);
        }
        // A package whose changes hatsu.config.ts does not watch would never cause a bump.
        if (w.dir !== "." && !covered(includes, w.dir)) {
            problems.push(`${w.dir} is not in the core include list of hatsu.config.lock.json`);
        }
    }
    // The lockfile records each workspace's version; a stale one passes `--frozen-lockfile`.
    const lockFile = path.join(root, "bun.lock");
    if (!existsSync(lockFile)) {
        problems.push("bun.lock is missing");
    } else {
        const lock = Bun.JSONC.parse(readFileSync(lockFile, "utf8")) as {
            workspaces?: Record<string, { version?: string }>;
        };
        for (const w of shared) {
            if (w.dir === ".") continue;
            const recorded = lock.workspaces?.[w.dir]?.version;
            if (recorded !== w.version) {
                problems.push(
                    `bun.lock records ${recorded} for ${w.dir}; the manifest says ${w.version}`,
                );
            }
        }
    }
    return problems;
}

// A `v<semver>` tag newer than the manifests means a tag moved ahead without syncing the
// core manifests. A bump commit not yet tagged is fine.
export function checkTags(root: string, tags: string[]): string[] {
    const current = sharedWorkspaces(root)[0]?.version;
    if (!current || !SEMVER.test(current)) return [];
    return tags
        .filter((tag) => tag.startsWith("v") && SEMVER.test(tag.slice(1)))
        .filter((tag) => compareSemver(tag.slice(1), current) > 0)
        .map(
            (tag) =>
                `${tag} is newer than the manifests (${current}); bump through Hatsu or sync core manifests`,
        );
}

export interface GitResult {
    status: number | null;
    stdout: string;
    stderr: string;
    error?: Error & { code?: string };
}

// Tag check from the outcome of `git tag --list 'v*' --merged HEAD`. No git binary or no
// repository (a source tarball, a Docker build context) means there are no tags to compare, so
// the check is skipped. Any other failure is reported rather than hiding the guard; a successful
// query with no tags is valid.
export function tagProblems(root: string, result: GitResult): string[] {
    if (result.error?.code === "ENOENT") return [];
    if (result.status === 0) return checkTags(root, result.stdout.split("\n"));
    if (result.status !== null && /not a git repository/i.test(result.stderr)) return [];
    const why = result.error ? String(result.error) : result.stderr.trim();
    return [`could not list release tags (git exit ${result.status}): ${why}`];
}

function setVersion(file: string, version: string) {
    const text = readFileSync(file, "utf8");
    if (!VERSION_LINE.test(text)) throw new Error(`${file} has no "version" line`);
    const next = text.replace(VERSION_LINE, `$1"${version}"`);
    // The first "version" line is the top-level one by convention; make sure it was.
    if (JSON.parse(next).version !== version) throw new Error(`${file}: not the top-level version`);
    writeFileSync(file, next);
}

// Rewrites the manifests of one version group: all of `core`, or a single independent one.
// Returns the directories it changed.
export function syncVersions(root: string, pkg: string, version: string): string[] {
    if (!SEMVER.test(version)) throw new Error(`"${version}" is not a version`);
    let dirs: string[];
    if (pkg === CORE) {
        dirs = sharedWorkspaces(root).map((w) => w.dir);
    } else {
        const dir = independentPackages(root).get(pkg);
        if (!dir) throw new Error(`${pkg} is not a package registered in hatsu.config.lock.json`);
        dirs = [dir];
    }
    for (const dir of dirs) setVersion(path.join(root, dir, "package.json"), version);
    return dirs;
}

if (import.meta.main) {
    const root = path.resolve(import.meta.dirname, "..");
    const program = new Command("versions")
        .exitOverride()
        .helpOption(false)
        .helpCommand(false)
        .configureOutput({ writeOut: () => {}, writeErr: () => {}, outputError: () => {} });
    program
        .command("check")
        .allowExcessArguments()
        .action(() => {
            const problems = checkVersions(root);
            const tags = spawnSync("git", ["tag", "--list", "v*", "--merged", "HEAD"], {
                cwd: root,
                encoding: "utf8",
            });
            problems.push(...tagProblems(root, tags));
            for (const problem of problems) console.error(problem);
            if (problems.length > 0) process.exit(1);
            console.log("Versions agree.");
        });
    program
        .command("sync")
        .argument("<package>")
        .argument("<version>")
        .allowExcessArguments()
        .action((pkg: string, version: string) => {
            const dirs = syncVersions(root, pkg, version);
            console.log(`${pkg} ${version}: ${dirs.join(", ")}`);
            // Workspace versions are recorded in the lockfile; the bump commit must hold both.
            const lock = spawnSync("bun", ["install", "--lockfile-only"], {
                cwd: root,
                stdio: "inherit",
            });
            if (lock.status !== 0) process.exit(lock.status ?? 1);
        });
    try {
        program.parse(process.argv.slice(2), { from: "user" });
    } catch (error) {
        if (!(error instanceof CommanderError)) throw error;
        console.error("usage: bun tooling/versions.ts sync <package|core> <version> | check");
        process.exit(2);
    }
}
