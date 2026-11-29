// The decisions of the release-PR workflow (.github/workflows/release-pr.yaml), kept out of YAML so
// they are unit tested: validating the dispatch inputs, choosing the version (the pre-release
// counter is computed here, never typed), the changelog range and the PR body. The workflow runs
// `plan` and `body`; nothing here pushes, tags, publishes or talks to GitHub.
//
//   bun tooling/release-pr.ts plan [--mode auto|explicit] [--base <X.Y.Z>] --channel <name>
//                                  (prints key=value lines; auto reads Cog's global version)
//   bun tooling/release-pr.ts body --version <v> --changelog <file> --out <file>
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Command, CommanderError } from "@commander-js/extra-typings";
import {
    CHANNELS,
    type Channel,
    channelOf,
    channelProblems,
    preReleasePattern,
    regressionProblems,
} from "./release-channels";
import { checkTag, isStable, previousStable, TAG_PATTERN } from "./release-core";
import { compareSemver } from "./semver-compare";

const root = path.resolve(import.meta.dirname, "..");

export const BASE_PATTERN = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;

// The channel names a dispatch may choose: every registered channel (stable included). The
// workflow's static `options` list is asserted to equal this.
export const channelNames = (channels: Channel[] = CHANNELS) => channels.map((c) => c.name);

// The highest counter of `v<base>-<channel>.N` tags plus one, or 1. Counters have no length limit
// in SemVer, so they are compared as BigInt, not as numbers that lose precision.
export function nextCounter(base: string, channel: Channel, tags: string[]): bigint {
    if (channel.preRelease === null) throw new Error("stable has no counter");
    const pattern = preReleasePattern(channel.preRelease);
    let highest = 0n;
    for (const tag of tags) {
        if (!tag.startsWith(`v${base}-`)) continue;
        const part = tag.slice(`v${base}-`.length);
        if (!pattern.test(part)) continue;
        const counter = BigInt(part.slice(part.lastIndexOf(".") + 1));
        if (counter > highest) highest = counter;
    }
    return highest + 1n;
}

// The changelog range. A stable release covers everything since the last stable tag (the
// pre-releases in between included); a pre-release covers everything since the previous tag of any
// kind. With nothing earlier the range starts at the root. Ranges end at the new tag, which cog has
// created locally by the time the changelog is generated.
export function changelogRange(version: string, tags: string[]): string {
    const valid = tags.filter((tag) => TAG_PATTERN.test(tag)).map((tag) => tag.slice(1));
    const previous = isStable(version)
        ? previousStable(tags, version)
        : (valid
              .filter((v) => compareSemver(v, version) < 0)
              .toSorted(compareSemver)
              .at(-1) ?? null);
    return `${previous ? `v${previous}` : ""}..v${version}`;
}

export interface Plan {
    version: string;
    channel: string;
    range: string;
}

// Validates the inputs and decides the version, or throws every reason it cannot.
export function planRelease(
    base: string,
    channelName: string,
    tags: string[],
    channels: Channel[] = CHANNELS,
): Plan {
    if (!BASE_PATTERN.test(base)) throw new Error(`${JSON.stringify(base)} is not X.Y.Z`);
    const channel = channels.find((c) => c.name === channelName);
    if (!channel) throw new Error(`${JSON.stringify(channelName)} is not a registered channel`);
    const version =
        channel.preRelease === null
            ? base
            : `${base}-${channel.name}.${nextCounter(base, channel, tags)}`;
    const problems = [
        ...checkTag(`v${version}`, channels),
        ...channelProblems(version, channels),
        ...regressionProblems(version, tags, channels),
    ];
    if (tags.includes(`v${version}`)) problems.push(`v${version} already exists`);
    if (problems.length > 0) throw new Error([...new Set(problems)].join("\n"));
    return { version, channel: channel.name, range: changelogRange(version, tags) };
}

// How Cog is called by `plan`: the default runs the binary in the repository root; the tests pass
// a fake, so the tooling suite needs no Cog installation.
export interface CogResult {
    status: number;
    stdout: string;
    stderr: string;
}
export type CogRun = (args: string[]) => CogResult;

export const cogRun: CogRun = (args) => {
    const done = spawnSync("cog", args, { cwd: root, encoding: "utf8" });
    return { status: done.status ?? 1, stdout: done.stdout ?? "", stderr: done.stderr ?? "" };
};

// The base the auto mode starts from: the single global `v<version>` line Cog prints from
// `cog bump --dry-run --auto [--pre '<channel>.*']`. Cog also prints one line per bumped package
// (`core-vX.Y.Z`, `@launchpad-kit/tsconfig-vX.Y.Z`), which is why the line must match exactly.
// Cog's own counter is checked against the registry's; the plan then recomputes the version from
// the base, so the bump stays the explicit `cog bump --version ... --include-packages`.
export function autoBase(channel: Channel, tags: string[], run: CogRun = cogRun): string {
    const args = ["bump", "--dry-run", "--auto"];
    if (channel.preRelease !== null) args.push("--pre", `${channel.name}.*`);
    const done = run(args);
    if (done.status !== 0) {
        throw new Error(
            `cog bump --dry-run --auto failed: ${done.stderr.trim() || done.stdout.trim()}`,
        );
    }
    const lines = done.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => TAG_PATTERN.test(line));
    if (lines.length === 0) {
        throw new Error(
            "nothing to release: no conventional commits that require a bump (use explicit mode to release anyway)",
        );
    }
    if (lines.length > 1) throw new Error(`cog printed more than one version: ${lines.join(", ")}`);
    const version = lines[0]!.slice(1);
    const found = channelOf(version);
    if (!found || found.name !== channel.name) {
        throw new Error(`${version} is not a ${channel.name} version`);
    }
    const core = version.split("-")[0]!;
    if (channel.preRelease !== null) {
        const counter = version.slice(core.length + channel.name.length + 2);
        const expected = nextCounter(core, channel, tags);
        if (BigInt(counter) !== expected) {
            throw new Error(
                `cog's counter ${counter} is not the next ${channel.name} counter (${expected}) for ${core}`,
            );
        }
    }
    return core;
}

// The whole decision: the mode and its inputs, the base (auto from Cog, explicit from the
// dispatch), the channel's version and the up-front refusals. Pure but for the injected Cog run.
export interface Planned {
    mode: string;
    base: string;
    plan: Plan;
}

export function planWith(
    mode: string,
    channelName: string,
    base: string | undefined,
    tags: string[],
    manifest: string,
    run: CogRun = cogRun,
): Planned {
    if (mode !== "auto" && mode !== "explicit") throw new Error(`${mode} is not auto or explicit`);
    if (mode === "auto" && base !== undefined) throw new Error("--base is for explicit mode only");
    if (mode === "explicit" && base === undefined) throw new Error("explicit mode needs --base");
    const channel = CHANNELS.find((c) => c.name === channelName);
    if (!channel) throw new Error(`${JSON.stringify(channelName)} is not a registered channel`);
    const chosen = mode === "auto" ? autoBase(channel, tags, run) : base!;
    const plan = planRelease(chosen, channelName, tags);
    // A target equal to the manifest is the no-op case (cog exits 0 and writes no commit). A lower
    // base is the documented backport case, out of scope here; cog refuses it as it does today.
    if (plan.version === manifest) {
        throw new Error(`${plan.version} is already the manifest version; nothing to bump`);
    }
    return { mode, base: chosen, plan };
}

// GitHub refuses a PR body of more than 65536 characters; the changelog of a first release can be
// long, so it is cut, with a note, well below that.
export const BODY_LIMIT = 60000;

// The PR description: what the PR is, what merging does not do, and the changelog.
const CUT_NOTE = "\n\n(The changelog is cut here; see CHANGELOG.md in this PR.)";

// Cuts on a code-point boundary, so a truncated body is still valid UTF-8 and never splits a
// character (`BODY_LIMIT` is counted in bytes, which is what GitHub limits).
function truncateUtf8(text: string, maxBytes: number): string {
    let bytes = 0;
    let end = 0;
    for (const char of text) {
        const size = Buffer.byteLength(char);
        if (bytes + size > maxBytes) break;
        bytes += size;
        end += char.length;
    }
    return text.slice(0, end);
}

export function prBody(
    version: string,
    channel: string,
    changelog: string,
    mode = "auto",
    base = "",
): string {
    const source =
        mode === "auto"
            ? `chosen automatically from the conventional commits (base \`${base}\`).`
            : `the explicit base \`${base}\`.`;
    const head = [
        `Release **v${version}** (${channel} channel), opened by the release PR workflow.`,
        "",
        `Version source: ${source}`,
        "",
        "Merging this pull request does **not** publish anything. After it is merged and `CI Passed` is",
        `green on the merge commit, \`release-tag.yaml\` creates the single tag \`v${version}\` on that`,
        "commit after the `release-tag` approval, and starts the release workflow at it",
        "(docs/releasing.md); creating the tag by hand is the fallback.",
        "",
        "## Changelog",
        "",
    ].join("\n");
    const full = `${head}${changelog.trim()}\n`;
    if (Buffer.byteLength(full) <= BODY_LIMIT) return full;
    const budget = BODY_LIMIT - Buffer.byteLength(head) - Buffer.byteLength(CUT_NOTE) - 1;
    return `${head}${truncateUtf8(changelog.trim(), Math.max(0, budget))}${CUT_NOTE}\n`;
}

// What the bump commit may touch. The push job of the workflow (which cannot run repository code)
// repeats these patterns in shell and `tooling/release-pr.spec.ts` asserts the two are the same:
// the manifests, the lockfile and the changelogs. Nothing else: no workflow, no script, no source.
export const ALLOWED_PATHS: RegExp[] = [
    /^package\.json$/,
    /^(apps|packages)\/[a-z0-9-]+\/package\.json$/,
    /^bun\.lock$/,
    /^CHANGELOG\.md$/,
    /^(apps|packages)\/[a-z0-9-]+\/CHANGELOG\.md$/,
];

export const allowedPath = (file: string) => ALLOWED_PATHS.some((pattern) => pattern.test(file));

// A manifest or the lockfile (its workspace entries) may change only on the line that holds the
// version, in exactly the shape it has today (the push job repeats these in shell; the spec runs it).
export const VERSION_LINES: { path: RegExp; line: RegExp }[] = [
    { path: /(^|\/)package\.json$|^bun\.lock$/, line: /^\s+"version": "[^"]*",$/ },
];

// The changed lines (old or new, without a diff prefix) of `file` that are not its version line;
// files outside VERSION_LINES (the changelogs) are not checked line by line; they are size-capped.
export function versionOnlyProblems(file: string, changedLines: string[]): string[] {
    const rule = VERSION_LINES.find((r) => r.path.test(file));
    if (!rule) return [];
    return changedLines
        .filter((line) => !rule.line.test(line))
        .map((line) => `${file}: ${JSON.stringify(line)} is not the version line`);
}

// The cap on any changed file, in bytes: about ten times the lockfile (200 KB) and far above a
// changelog that gains one release per section, but finite, so a huge blob is refused.
export const MAX_FILE_BYTES = 2097152;

export interface ChangedFile {
    // The raw `git diff` fields: modes and the status letter.
    oldMode: string;
    newMode: string;
    status: string;
    path: string;
    size?: number;
}

// Why a bump commit's changes are refused: a path outside the allowlist, a deletion or a rename, a
// symlink or an executable file, or nothing changed at all.
export function changedFileProblems(files: ChangedFile[]): string[] {
    if (files.length === 0) return ["the commit changes nothing"];
    const problems: string[] = [];
    for (const file of files) {
        if (!allowedPath(file.path)) problems.push(`${file.path} is not an allowed path`);
        if (file.size !== undefined && file.size > MAX_FILE_BYTES) {
            problems.push(`${file.path} is larger than ${MAX_FILE_BYTES} bytes`);
        }
        if (VERSION_LINES.some((rule) => rule.path.test(file.path)) && file.status !== "M") {
            problems.push(`${file.path} must be modified, not added`);
        }
        if (file.status !== "A" && file.status !== "M") {
            problems.push(
                `${file.path}: status ${file.status} is not an addition or a modification`,
            );
        }
        if (file.newMode !== "100644" || !["100644", "000000"].includes(file.oldMode)) {
            problems.push(
                `${file.path}: mode ${file.oldMode} to ${file.newMode} is not a plain file`,
            );
        }
    }
    return problems;
}

function tagsInGit(): string[] {
    const done = spawnSync("git", ["tag", "--list", "v*"], { cwd: root, encoding: "utf8" });
    if (done.status !== 0) throw new Error(`git tag failed: ${done.stderr}`);
    return done.stdout.split("\n").filter(Boolean);
}

function main(argv: string[]) {
    const program = new Command("release-pr")
        .exitOverride()
        .helpOption(false)
        .helpCommand(false)
        .configureOutput({ writeOut: () => {}, writeErr: () => {}, outputError: () => {} });
    program
        .command("plan")
        .option("--mode <mode>", "auto or explicit", "auto")
        .requiredOption("--channel <channel>")
        .option("--base <base>")
        .action((options) => {
            const manifest = (
                JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
                    version: string;
                }
            ).version;
            const planned = planWith(
                options.mode,
                options.channel,
                options.base,
                tagsInGit(),
                manifest,
            );
            console.log(`mode=${planned.mode}`);
            console.log(`base=${planned.base}`);
            console.log(`version=${planned.plan.version}`);
            console.log(`channel=${planned.plan.channel}`);
            console.log(`range=${planned.plan.range}`);
        });
    program
        .command("body")
        .requiredOption("--version <version>")
        .option("--mode <mode>", "auto or explicit", "auto")
        .option("--base <base>", "the base the version came from", "")
        .requiredOption("--changelog <file>")
        .requiredOption("--out <file>")
        .action((options) => {
            const version = options.version;
            if (checkTag(`v${version}`).length > 0)
                throw new Error(`${version} is not a release version`);
            writeFileSync(
                options.out,
                prBody(
                    version,
                    channelOf(version)?.name ?? "unknown",
                    readFileSync(options.changelog, "utf8"),
                    options.mode,
                    options.base,
                ),
            );
        });
    try {
        program.parse(argv, { from: "user" });
    } catch (error) {
        if (error instanceof CommanderError) {
            console.error(
                "usage: bun tooling/release-pr.ts plan [--mode auto|explicit] [--base <X.Y.Z>] --channel <name> | body ...",
            );
            process.exit(2);
        }
        console.error(error instanceof Error ? error.message : error);
        process.exit(1);
    }
}

if (import.meta.main) main(process.argv.slice(2));
