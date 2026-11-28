import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TAG_PATTERN } from "./release-plan";

// The tag is what starts a release, and it is now created by a workflow instead of a maintainer's
// `git push`. These assertions run the parts that decide: the job conditions, the shell that
// re-checks the data after the approval, and the create-only tag through a fake `gh`.
const file = readFileSync(
    path.join(import.meta.dirname, "..", ".github/workflows/release-tag.yaml"),
    "utf8",
);
interface Step {
    name?: string;
    id?: string;
    uses?: string;
    run?: string;
    if?: string;
    with?: Record<string, unknown>;
    env?: Record<string, string>;
}
interface Job {
    if?: string;
    needs?: string[];
    environment?: string;
    permissions?: Record<string, string>;
    outputs?: Record<string, string>;
    steps: Step[];
}
const wf = Bun.YAML.parse(file) as {
    on: Record<string, unknown>;
    permissions: Record<string, string>;
    concurrency: { group: string; "cancel-in-progress": boolean };
    jobs: Record<string, Job>;
};
const wait = wf.jobs.wait!;
const tag = wf.jobs.tag!;
const stepNamed = (job: Job, name: string) => job.steps.find((s) => s.name === name)!;
const runs = (job: Job) => job.steps.map((s) => s.run ?? "").join("\n");

describe("release tag trigger", () => {
    it("runs on the close of a pull request into main, and nothing else", () => {
        expect(Object.keys(wf.on)).toEqual(["pull_request"]);
        expect(wf.on.pull_request).toEqual({ types: ["closed"], branches: ["main"] });
        expect(wf.permissions).toEqual({});
        expect(file).not.toMatch(/^\s+push:|workflow_dispatch|schedule|workflow_run/m);
    });

    it("only tags a merged release branch of this repository", () => {
        const condition = wait.if!.replace(/\s+/g, " ");
        expect(condition).toContain("github.event.pull_request.merged == true");
        expect(condition).toContain(
            "github.event.pull_request.head.repo.full_name == github.repository",
        );
        expect(condition).toContain("startsWith(github.event.pull_request.head.ref, 'release/')");
        expect(tag.if).toBeUndefined();
    });
});

describe("release tag jobs", () => {
    it("waits with read-only permissions and no environment", () => {
        expect(wait.permissions).toEqual({ contents: "read", checks: "read" });
        expect(wait.environment).toBeUndefined();
        expect(wait.steps.map((s) => s.uses).filter(Boolean)).toEqual([
            "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
            "./.github/actions/setup-workspace",
        ]);
        // GITHUB_SHA of a pull_request event is not this pull request's merge commit (for a merged
        // close it is the base branch's tip), so the checkout and every check name it explicitly.
        for (const name of [
            "The version is a release version",
            "The version equals every published manifest",
            "The merge commit is on main",
            "CI Passed on the merge commit",
        ]) {
            expect(stepNamed(wait, name).env?.COMMIT ?? stepNamed(wait, name).env?.VERSION).toMatch(
                /steps\.data\.outputs\./,
            );
        }
        expect(stepNamed(wait, "Check out the merge commit").with?.ref).toBe(
            "${{ steps.data.outputs.commit }}",
        );
        const text = runs(wait);
        expect(text).toContain('release-plan.ts guard "v$VERSION"');
        expect(text).toContain('release-plan.ts verify-tag "v$VERSION"');
        expect(text).toContain('git merge-base --is-ancestor "$COMMIT" origin/main');
        expect(text).toContain('release-plan.ts ci-wait "$COMMIT"');
    });

    it("creates the tag in a job that holds the write token and runs no repository code", () => {
        expect(tag.needs).toEqual(["wait"]);
        expect(tag.environment).toBe("release-tag");
        expect(tag.permissions).toEqual({ contents: "write", actions: "write" });
        expect(tag.steps.filter((s) => s.uses)).toEqual([]);
        const text = runs(tag);
        expect(text).not.toMatch(
            /\b(bun(?!\.lock)|bunx|npm|npx|node|yarn|pnpm|omni|cog|python|perl|ruby|make|curl|wget)\b|tooling\/|sh -c/,
        );
    });

    it("creates the tag through the API and starts the release at it", () => {
        const create = stepNamed(tag, "Create the tag").run!;
        const dispatch = stepNamed(tag, "Start the release workflow at the tag").run!;
        expect(create).toContain("gh api -X POST");
        // The only write is that one creation: no move, no delete, no other dispatch.
        expect(create).not.toMatch(/-X (PUT|PATCH|DELETE)/);
        expect(create).not.toMatch(/\bgit (push|tag)\b/);
        expect(dispatch.trim()).toBe(
            'gh workflow run release.yaml --repo "$GITHUB_REPOSITORY" --ref "v$VERSION"',
        );
    });
});

describe("release tag data validation", () => {
    const validate = stepNamed(tag, "Validate the data").run!;

    function outcome(version: string, commit = "a".repeat(40)) {
        const done = spawnSync("bash", ["-e", "-c", validate], {
            env: { PATH: process.env.PATH!, VERSION: version, COMMIT: commit },
            encoding: "utf8",
        });
        return done.status;
    }

    it("repeats the release tag pattern of tooling/release-plan.ts", () => {
        const pattern = /semver='([^']+)'/.exec(validate)![1]!;
        expect(new RegExp(pattern).source).toBe(TAG_PATTERN.source);
    });

    // The channel rules (a pre-release is `<channel>.<N>` of a registered channel) are the
    // `guard` command's, which `wait` ran on this version and `release.yaml` runs again; this
    // shell only repeats the tag's shape.
    it("accepts release versions only", () => {
        for (const version of ["0.1.0", "0.1.0-rc.1", "10.0.0-rc.12"]) {
            expect(outcome(version), version).toBe(0);
        }
        for (const version of [
            "",
            "v0.1.0",
            "0.1",
            "01.0.0",
            "0.1.0+build.5",
            "0.1.0 ",
            " 0.1.0",
        ]) {
            expect(outcome(version), JSON.stringify(version)).not.toBe(0);
        }
        expect(outcome(`0.1.0-rc.${"1".repeat(120)}`)).not.toBe(0);
    });

    it("requires a merge commit id", () => {
        expect(outcome("0.1.0", "abc")).not.toBe(0);
        expect(outcome("0.1.0", "A".repeat(40))).not.toBe(0);
        expect(outcome("0.1.0", "a".repeat(41))).not.toBe(0);
    });
});

// A fake `gh`: the tag lookup answers from `ref`, or 404 when it is absent, or the failure in
// `ref-error`; the annotated-tag dereference answers from `annotated-target`. The two write calls
// leave markers, so the test sees whether the tag was created, reused and dispatched.
const FAKE_GH = `#!/usr/bin/env bash
set -euo pipefail
dir="\${GH_FAKE_DIR:?}"
echo "$*" >> "$dir/calls.log"
if [ "\${1:-}" = "api" ] && [ "\${2:-}" = "-X" ]; then
  [ "\${3:-}" = "POST" ] || { echo "unexpected method \${3:-}" >&2; exit 1; }
  touch "$dir/created"
  exit 0
fi
case "\${1:-} \${2:-}" in
  "api "*)
    case "\${2:-}" in
      */git/tags/*)
        if [ -f "$dir/annotated-target" ]; then cat "$dir/annotated-target"; else
          echo "gh: Not Found (HTTP 404)" >&2
          exit 1
        fi
        ;;
      *)
        if [ -f "$dir/ref-error" ]; then cat "$dir/ref-error" >&2; exit 1; fi
        if [ -f "$dir/ref" ]; then cat "$dir/ref"; else
          echo "gh: Not Found (HTTP 404)" >&2
          exit 1
        fi
        ;;
    esac
    ;;
  "workflow run") touch "$dir/dispatched" ;;
esac
`;

describe("release tag creation, run for real", () => {
    const create = stepNamed(tag, "Create the tag").run!;
    const dispatch = stepNamed(tag, "Start the release workflow at the tag").run!;
    const commit = "a".repeat(40);
    const other = "b".repeat(40);

    function run(files: Record<string, string> = {}) {
        const dir = mkdtempSync(path.join(tmpdir(), "release-tag-"));
        const bin = path.join(dir, "bin");
        mkdirSync(bin);
        writeFileSync(path.join(bin, "gh"), FAKE_GH);
        chmodSync(path.join(bin, "gh"), 0o755);
        for (const [name, text] of Object.entries(files)) {
            writeFileSync(path.join(dir, name), text);
        }
        const env = {
            PATH: `${bin}:${process.env.PATH}`,
            GH_FAKE_DIR: dir,
            RUNNER_TEMP: dir,
            GITHUB_REPOSITORY: "launchpad-kit/launchpad",
            VERSION: "0.1.0-rc.1",
            COMMIT: commit,
        };
        const created = spawnSync("bash", ["-e", "-c", create], { env, encoding: "utf8" });
        const started =
            created.status === 0
                ? spawnSync("bash", ["-e", "-c", dispatch], { env, encoding: "utf8" })
                : null;
        return {
            created: created.status,
            started: started?.status ?? null,
            calls: readFileSync(path.join(dir, "calls.log"), "utf8"),
            posted: existsSync(path.join(dir, "created")),
            dispatched: existsSync(path.join(dir, "dispatched")),
        };
    }

    it("creates the tag on the merge commit and starts the release", () => {
        const done = run();
        expect(done.created).toBe(0);
        expect(done.started).toBe(0);
        expect(done.posted).toBe(true);
        expect(done.calls).toContain("-f ref=refs/tags/v0.1.0-rc.1");
        expect(done.calls).toContain(`-f sha=${commit}`);
        expect(done.calls).toContain("workflow run release.yaml");
        expect(done.calls).toContain("--ref v0.1.0-rc.1");
        expect(done.dispatched).toBe(true);
    });

    it("reuses a tag that already points at the merge commit", () => {
        const done = run({ ref: `commit ${commit}` });
        expect(done.created).toBe(0);
        expect(done.posted).toBe(false);
        expect(done.started).toBe(0);
    });

    it("reuses an annotated tag that names the merge commit", () => {
        const done = run({ ref: `tag ${"c".repeat(40)}`, "annotated-target": commit });
        expect(done.created).toBe(0);
        expect(done.posted).toBe(false);
        expect(done.started).toBe(0);
        expect(done.calls).toContain(`/git/tags/${"c".repeat(40)}`);
    });

    it("refuses a tag that points anywhere else, and dispatches nothing", () => {
        for (const ref of [`commit ${other}`, `tag ${other}`]) {
            const done = run({ ref, "annotated-target": other });
            expect(done.created, ref).not.toBe(0);
            expect(done.posted, ref).toBe(false);
            expect(done.started, ref).toBeNull();
            expect(done.calls, ref).not.toContain("workflow run");
        }
    });

    it("fails closed when the tag cannot be looked up", () => {
        for (const error of [
            "gh: HTTP 500: Internal Server Error",
            // Only a 404 at the end of the message means "absent".
            "gh: server error (HTTP 500), see the HTTP 404 documentation",
        ]) {
            const done = run({ "ref-error": error });
            expect(done.created, error).not.toBe(0);
            expect(done.posted, error).toBe(false);
            expect(done.started, error).toBeNull();
            expect(done.calls, error).not.toContain("api -X POST");
        }
    });
});
