import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Channel, CHANNELS } from "./release-channels";
import { autoBase } from "./release-pr";

// The parse `plan --mode auto` depends on, exercised against the real Cog and this repository's
// own monorepo `cog.toml`. CI's test job installs the pinned Cog 7.0.0 (`.github/workflows/ci.yaml`
// passes cocogitto-version to the setup action); without Cog the suite skips locally rather than
// failing a developer's checkout.
const root = path.resolve(import.meta.dirname, "..");
const installed = spawnSync("cog", ["--version"], { encoding: "utf8" }).status === 0;
const stable = CHANNELS.find((c) => c.name === "stable")!;
const rc = CHANNELS.find((c) => c.name === "rc")!;

const dirs: string[] = [];
afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

// A monorepo with this repository's cog.toml: the core plus the three tooling packages, each with
// a manifest at the released version.
function monorepo(version: string, tags: string[], commits: string[]): string {
    const dir = mkdtempSync(path.join(tmpdir(), "cog-mono-"));
    dirs.push(dir);
    cpSync(path.join(root, "cog.toml"), path.join(dir, "cog.toml"));
    mkdirSync(path.join(dir, "tooling/changelog"), { recursive: true });
    cpSync(
        path.join(root, "tooling/changelog/changelog.tera"),
        path.join(dir, "tooling/changelog/changelog.tera"),
    );
    // The bump hook is the repository's version sync; a no-op stub is enough here.
    writeFileSync(path.join(dir, "tooling/versions.ts"), "process.exit(0);\n");
    writeFileSync(
        path.join(dir, "package.json"),
        `{"name":"root","private":true,"version":"${version}","workspaces":["apps/*","packages/*"]}\n`,
    );
    for (const pkg of [
        "apps/controller",
        "packages/tsconfig",
        "packages/vite-config",
        "packages/vitest-config",
    ]) {
        mkdirSync(path.join(dir, pkg), { recursive: true });
        writeFileSync(
            path.join(dir, pkg, "package.json"),
            `{"name":"${pkg}","version":"${version}"}\n`,
        );
        writeFileSync(path.join(dir, pkg, "index.txt"), "x\n");
    }
    writeFileSync(path.join(dir, "apps/controller/core.ts"), "x\n");
    const git = (...args: string[]) => {
        const done = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
        if (done.status !== 0) throw new Error(`git ${args.join(" ")}: ${done.stderr}`);
    };
    git("init", "-q", "-b", "main");
    git("config", "user.email", "71768661+cs-clarence@users.noreply.github.com");
    git("config", "user.name", "Clarence Delmacio Manuel");
    git("add", "-A");
    git("commit", "-qm", "chore: seed");
    for (const tag of tags) git("tag", `v${tag}`);
    for (const [index, message] of commits.entries()) {
        // Every commit touches the core's include globs; a file outside them is not a change to
        // any package and Cog reports "no conventional commits".
        writeFileSync(path.join(dir, "apps/controller", `change-${index}.ts`), "x\n");
        git("add", "-A");
        git("commit", "-qm", message);
    }
    return dir;
}

const runIn = (dir: string) => (args: string[]) => {
    const done = spawnSync("cog", args, { cwd: dir, encoding: "utf8" });
    return { status: done.status ?? 1, stdout: done.stdout ?? "", stderr: done.stderr ?? "" };
};

const channel = (name: string): Channel => CHANNELS.find((c) => c.name === name)!;

describe.skipIf(!installed)("Cog with this repository's monorepo config", () => {
    it("prints package lines and one global line, and auto reads the global one", () => {
        const dir = monorepo("0.0.0", ["0.0.0"], ["feat: a core change"]);
        expect(runIn(dir)(["bump", "--dry-run", "--auto"]).stdout).toMatch(/^core-v0\.1\.0$/m);
        expect(autoBase(stable, ["v0.0.0"], runIn(dir))).toBe("0.1.0");
    });

    it("reads the rc line and accepts the counter it prints", () => {
        const dir = monorepo("0.1.0-rc.1", ["0.1.0-rc.1"], ["fix: a core change"]);
        expect(runIn(dir)(["bump", "--dry-run", "--auto", "--pre", "rc.*"]).stdout).toMatch(
            /^v0\.1\.0-rc\.2$/m,
        );
        expect(autoBase(rc, ["v0.1.0-rc.1"], runIn(dir))).toBe("0.1.0");
    });

    it("refuses --auto together with --include-packages", () => {
        const dir = monorepo("0.0.0", ["0.0.0"], ["feat: a core change"]);
        const done = runIn(dir)(["bump", "--dry-run", "--auto", "--include-packages"]);
        expect(done.status).not.toBe(0);
        expect(done.stderr).toContain("--include-packages");
    });

    it("prints no global line when nothing requires a bump", () => {
        const dir = monorepo("0.1.0", ["0.1.0"], ["docs: only"]);
        expect(() => autoBase(stable, ["v0.1.0"], runIn(dir))).toThrow(/nothing to release/);
    });

    it("writes a platform-agnostic file and a linked release body", () => {
        const dir = monorepo("0.0.0", ["0.0.0"], ["feat(api): a change"]);
        const git = (...args: string[]) => {
            const done = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
            if (done.status !== 0) throw new Error(`git ${args.join(" ")}: ${done.stderr}`);
        };
        git(
            "commit",
            "--amend",
            "-m",
            "feat(api): a change",
            "-m",
            "Co-authored-by: Jane Doe <jane@example.com>",
        );
        const bump = spawnSync("cog", ["bump", "--version", "0.1.0", "--include-packages"], {
            cwd: dir,
            encoding: "utf8",
        });
        expect(bump.status).toBe(0);
        const file = readFileSync(path.join(dir, "CHANGELOG.md"), "utf8");
        // The file is platform-agnostic: no repository URLs, commit/compare links or handles,
        // just the git names. (The header and footer are Cog's own text, not this template's.)
        expect(file).not.toContain("launchpad-kit/launchpad");
        expect(file).not.toMatch(/\[@/);
        expect(file).toContain("### Package updates");
        expect(file).toMatch(
            /- \(\*\*api\*\*\) a change - \([0-9a-f]{7}\) - Clarence Delmacio Manuel, Jane Doe/,
        );
        // The release PR body is the GitHub-facing text, rendered with Cog's remote template.
        const body = spawnSync(
            "cog",
            [
                "changelog",
                "--template",
                "remote",
                "--remote",
                "github.com",
                "--owner",
                "launchpad-kit",
                "--repository",
                "launchpad",
                "v0.0.0..v0.1.0",
            ],
            { cwd: dir, encoding: "utf8" },
        );
        expect(body.status).toBe(0);
        expect(body.stdout).toContain("[@cs-clarence](https://github.com/cs-clarence)");
        expect(body.stdout).toContain("https://github.com/launchpad-kit/launchpad/compare/");
    });

    it("promotes an rc to its stable base when a change lands", () => {
        const dir = monorepo("0.1.0-rc.1", ["0.1.0-rc.1"], ["fix: a core change"]);
        expect(autoBase(channel("stable"), ["v0.1.0-rc.1"], runIn(dir))).toBe("0.1.0");
    });
});
