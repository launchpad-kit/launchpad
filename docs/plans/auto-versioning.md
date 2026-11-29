# Plan: automatic and explicit versioning for the release PR

Status: approved by the independent plan review and implemented in this change. Written 2026-11-29
against `main` at `c602b17` (#134) plus the release-PR body fix in #136. The matrix comes from `cog 7.0.0` in throwaway repositories with
this repository's own `cog.toml` monorepo layout and from running the repository's validators
(`tooling/release-channels.ts`, `tooling/release-core.ts`, `tooling/release-pr.ts`) against the
answers. Nothing was tagged, pushed, committed or published.

## Goal

The Release PR dispatch gets two ways to choose the version, with the same invariants:

- **auto**: Cog derives the next version from the conventional commits since the latest tag. Cog is
  used to **compute the base**, not to make the bump: the existing explicit path still runs
  `cog bump --version <version> --include-packages`, so the lockstep manifests, the `sync core`
  hook, the changelog and the push validation are unchanged.
- **explicit**: today's behaviour — a base `X.Y.Z`, the channel's counter computed from the tags.

The channel defaults to **stable** and is chosen otherwise. The registry rules stay the only
authority: a version that would demote a channel (rc to beta, stable to rc) or repeat an existing
tag is refused in both modes, and auto's answer is never trusted on its own — it goes through the
same checks as an explicit one.

## Prototype

Method: two temp repos. The **monorepo** runs (Cog's output shape, the tooling-only line, the
`--auto --include-packages` conflict, no tags) use this repository's own `cog.toml` and manifests for
`core` plus the three tooling packages; the **version-cycle** matrix (rc counters, stable after rc,
`feat!`) uses a minimal single-package `cog.toml`, where Cog's answer is unambiguous. Both feed
`planRelease` and the registry checks. They are not interchangeable: the minimal repo does not model
the package lines.

### Cog's behaviour with this monorepo (the shape that matters)

- `cog bump --auto --include-packages` is **rejected by the CLI** (`--auto` cannot be used with
  `--include-packages`). Auto therefore cannot make the bump; it can only compute a version.
- `--auto` prints **one line per bumped package plus the global tag**. A core `feat:` after
  `v0.0.0` printed `core-v0.1.0` and `v0.1.0`; a tooling-only `fix:` printed
  `@launchpad-kit/tsconfig-v0.0.1` and `v0.0.1`; `--pre 'rc.*'` appended `-rc.1` to each.
- The **global line** is the one to read: `v<semver>` with no package prefix, exactly one. A
  tooling-only change still produces one (a patch of the core), so auto never fails silently for a
  tooling-only cycle.
- With no tags at all (this repository today) Cog falls back to `0.0.0`; a core `feat:` gives
  `v0.1.0`, `--pre 'rc.*'` gives `v0.1.0-rc.1`. A seed tag is unnecessary.
- Only `docs:`/`chore:` commits print “No conventional commits …” **with exit 0** and no global
  line; auto must treat “no `v` line” as “nothing to release”.
- `--pre` without a value falls back to the configured `pre` (none here, so `alpha.1`); the channel
  name must always be passed explicitly, and stdout carries the `v` from `tag_prefix`.

### The version cycle (base from the global line, then the explicit plan)

| state                                    | `--auto` base  | stable / rc plan              |
| ---------------------------------------- | -------------- | ----------------------------- |
| no tags + `feat:`                        | `0.1.0`        | `0.1.0` / `0.1.0-rc.1`        |
| `v0.0.0` + `feat:`                       | `0.1.0`        | `0.1.0` / `0.1.0-rc.1`        |
| `v0.1.0` + `fix:`                        | `0.1.1`        | `0.1.1` / `0.1.1-rc.1`        |
| `v0.1.0` + `feat:`                       | `0.2.0`        | `0.2.0` / `0.2.0-rc.1`        |
| `v0.1.0` + `feat!:`                      | `0.2.0`        | `0.2.0` / `0.2.0-rc.1`        |
| `v0.1.0-rc.1` + `fix:`, stable promotion | `0.1.0`        | `0.1.0` / `0.1.0-rc.2`        |
| `v0.1.0-rc.1` + `fix:`                   | `0.1.0`        | `0.1.0` / `0.1.0-rc.2`        |
| `v0.1.0-rc.2` + `fix:`                   | `0.1.0`        | `0.1.0` / `0.1.0-rc.3`        |
| `v0.9.0` + `feat!:`                      | `0.10.0`       | `0.10.0` / `0.10.0-rc.1`      |
| tooling-only `fix:`                      | `0.0.1`        | `0.0.1` / `0.0.1-rc.1`        |
| `docs:` only                             | no global line | refuse (“nothing to release”) |

Every base above passed `planRelease`; the rc answers match `nextCounter`. The demotion rules were
checked separately: `rc` after stable `0.1.0` is refused, and `beta` after `rc.1` or after stable
is refused (with a `beta` row injected into the registry).

### Explicit (unchanged)

| Case                                               | Result                                                                               |
| -------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `v0.9.0`, base `1.0.0`                             | `1.0.0`                                                                              |
| `v0.1.0`, base `0.2.0`                             | `0.2.0`                                                                              |
| `v0.1.0`, base `0.1.0`, **rc**                     | refused: `v0.1.0 (stable) exists, so 0.1.0-rc.1 (rc) would go backwards`             |
| `v0.1.0-rc.1`, base `0.1.0`, rc                    | `0.1.0-rc.2`                                                                         |
| `v0.1.0-rc.1`, `v0.1.0-rc.2`, base `0.1.0`, stable | `0.1.0`                                                                              |
| `v0.2.0`, base `0.1.5` (backport)                  | validation passes, **cog later refuses**: `version MUST be greater than current one` |
| `v0.1.0-rc.1`, base `0.1.0`, `beta` (row injected) | refused: rc exists, beta would go backwards                                          |
| `v0.1.0`, base `0.1.0`, `beta`                     | refused: stable exists, beta would go backwards                                      |

## Findings that shape the design

1. **Cog cannot make this bump.** `--auto` conflicts with `--include-packages`, and only
   `--include-packages` produces the lockstep bump the repository validates. Auto therefore
   computes the base from the global `v` line and the existing explicit path makes the commit.
2. **Auto never reaches `1.0.0`.** `v0.9.0` + `feat!:` gives `0.10.0`; Cog documents that `--auto`
   never bumps `0.y.z` to `1.0.0`. `1.0.0` stays explicit, by design.
3. **“Nothing to release” is not an error.** Only `docs:`/`chore:` commits print a sentence with
   exit 0 and no `v` line; auto must refuse with a clear message, not parse the sentence.
4. **The counter belongs to the explicit plan, and Cog's line is a full version.** Cog's counter
   comes from the latest tag; the plan's `nextCounter` is scoped to `v<base>-<channel>.*`. Auto's
   global line is `v0.2.0-rc.1`, so it must be parsed as a version and checked (channel, counter)
   before its core is used as the base; a mismatch is refused.
   **Stable promotion.** With the real monorepo config, `--auto` after `v0.1.0-rc.1` plus a
   `fix:` printed the package lines and `v0.1.0`, so auto can promote. With no bump-worthy commit
   since the tag it printed “No conventional commits …” and no line (the exact result depends on
   what Cog still counts as unreleased), so auto refuses “nothing to release” and that promotion
   is done in explicit mode.
5. **`--pre` without a value is not “rc”.** It falls back to the configured `pre` (none here), so
   the channel name must always be passed.
6. **stdout carries the tag prefix.** With `tag_prefix = "v"`, the global line is `v1.2.3`; strip
   one leading `v` and nothing else.
7. **No seed tag.** The repository has no tags at all; Cog's `0.0.0` fallback (its warning is not a
   version) is the baseline, and the first changelog covers all history. A seed at the tip would
   cut the history out of the first changelog (`changelogRange` starts at the last stable tag).
8. **Backports cannot be produced, and cannot pass the gates.** A base below the latest tag fails
   in Cog, and `checkTags` rejects a manifest version below a reachable tag, so a backport bump on
   `main` would fail `check:versions`. The documented support is removed rather than promised as a
   manual route.

## Proposed design

### Inputs (`release-pr.yaml`)

| Input     | Values                               | Default  | Notes                                                                     |
| --------- | ------------------------------------ | -------- | ------------------------------------------------------------------------- |
| `mode`    | `auto`, `explicit`                   | `auto`   | decided                                                                   |
| `channel` | registered channels (`stable`, `rc`) | `stable` | decided                                                                   |
| `base`    | `X.Y.Z`                              | empty    | **explicit only**: required there, refused in `auto` before anything runs |

### `tooling/release-pr.ts`

- `planRelease(base, channel, tags)` stays the authority for the version, the counter and the
  registry checks.
- Add `autoBase(channel, tags, run = cogRun)`:
    1. `run(["bump", "--dry-run", "--auto"] + (stable ? [] : ["--pre", `<channel>.*`]))` — no
       `--include-packages`.
    2. Take stdout lines matching exactly `^v<semver>$` (`TAG_PATTERN`); require exactly one.
    3. Strip the `v`: this is the **full candidate version**, not the base (`v0.2.0-rc.1` gives
       `0.2.0-rc.1`). Require `channelOf(candidate)` to be the selected channel. For a pre-release
       channel, require its counter to equal `nextCounter(core, channel, tags)`; for stable there is
       no counter (`nextCounter` throws for it), so require the candidate to have no pre-release.
       Otherwise refuse.
    4. Return the core `X.Y.Z` as the base. No global line → refuse “nothing to release”.
    5. A non-zero exit, or stderr ending in a cause, is refused with Cog's message.
- `plan` (the command): `--mode auto|explicit`, `--channel`, `--base` (explicit only).
    1. In auto mode, `base = autoBase(channel)`; in explicit mode, `--base` is required and refused
       in auto mode if present.
    2. `plan = planRelease(base, channel, tags)`.
    3. Refuse `plan.version` **equal to** the checked-out root manifest version (`package.json` at
       the checked-out `main`): that is the no-op case (`cog bump` exits 0 and writes no commit). A
       version _below_ the manifest is the documented backport case, out of scope here, and is not
       refused — it keeps failing inside `cog bump` as it does today. (Cog itself refuses a target
       below the latest tag, so the equal case is the one the up-front check adds.)
    4. Print `mode=`, `base=`, `version=`, `channel=`, `range=`.
- `run` is injected so tests need no `cog`; the default wraps `spawnSync("cog", …)`.

### Workflow

- `prepare` runs `plan` with the inputs and **outputs `base` as well as `version`/`channel`**. The
  bump stays `cog bump --version "$VERSION" --include-packages`, so the lockstep, `sync core`,
  the changelog and the push validation are untouched.
- The `push` job keeps the dispatch input and the plan separate: `BASE_INPUT` from
  `inputs.base`, `BASE_PLAN` from the `prepare` output, and **`MODE` from `inputs.mode`**, not from
  prepare (prepare runs repository code and must not be able to switch off the explicit binding).
  `push` validates `MODE` against the two allowed values and, in explicit mode, requires
  `BASE_PLAN = BASE_INPUT` before the existing “the version core is the base” check; in auto mode
  `BASE_INPUT` is empty and only `BASE_PLAN` is used. No other push validation changes.

    **Trust boundary, stated plainly.** `prepare` already chooses the _counter_ and produces the
    version in explicit mode; the dispatch only binds the base. In auto mode the base joins the
    counter on the prepare side, so `push` checks that the bundle carries the planned version, not
    that the plan is the version the dispatch would have chosen — there is no dispatch base to bind
    to. The human gates are unchanged: the PR shows the title and the body states the mode and the
    base, and the `release-tag`/`release` approvals see the tag. Making `push` re-derive the auto
    base would mean running repository code in the write job, which the split exists to avoid.

- `prBody` states the mode and the source: “Version 0.1.0 (stable), chosen automatically from the
  conventional commits since v0.0.0” or “explicit base 0.2.0”.
- The concurrency group stays `release-pr-${{ inputs.base }}`. Auto's empty base gets its own group,
  separate from every sync dispatch (which always carries the parsed base), and a same-version race
  between the two is arbitrated by the create-only branch push, not by a shared queue.

### All validations up front

`plan` refuses everything before `cog bump` writes: mode and its inputs, the base shape, the
channel, the counter, the tag shape and channel support (`checkTag`), the demotion rules
(`regressionProblems`), “the tag does not exist”, auto's parse (exactly one global line, the right
channel) and the “not the current manifest version” check. The push job's version-line check stays as the last gate
for a bundle that disagrees with the plan; it is not where a user error is discovered. A backport
base below the latest tag is not refused here: that policy is out of scope, so it keeps failing
inside `cog bump` as it does today.

### Release-PR sync

`release-pr-sync.yaml` re-dispatches Release PR from the queued `release-sync-retry/<version>`
markers and for each stale `release/<version>` PR, with the base and channel parsed from the branch
name. With `mode` defaulting to auto, that would re-plan from the new tip and could change the
version (a `feat:` landing after the original dispatch would turn `0.1.0-rc.1` into `0.2.0-rc.1`).

Decision: **the sync always passes `-f mode=explicit`**, with the parsed base and channel. A
regenerated release keeps the version the maintainer dispatched, includes the new tip in its bump
commit and changelog, and the branch name, the marker and the PR title stay the same. Both dispatch
sites need the extra `-f`; the sync spec's fake `gh` must parse and record `mode`.

The **full version** in the branch name is the thing to pin, not the base: `planRelease` recomputes
the counter from the tags, so re-dispatching `base=0.1.0` for a stale `release/0.1.0-rc.1` after
`v0.1.0-rc.2` exists would plan `rc.3` under the old branch name. Before dispatching, the sync reads
**every page** of the tags (`gh api --paginate`, failing closed on any error or an unreadable
response), keeps only the valid release tags, parses the branch's full version and compares them
with SemVer precedence: if any tag is greater than or equal to it (the same core's newer counter, a
stable of that core, or a newer release), the PR is superseded — it is closed with a note
(“superseded by vX.Y.Z”) and no dispatch happens. Otherwise no tag of that base/channel has
appeared, `planRelease` recomputes exactly the branch's version, and the dispatch is safe. The same
comparison covers a stable that supersedes an rc, which the base-only check missed.

The retry markers keep their current behaviour: written before a recovery, removed once the
dispatch is accepted, drained by later runs. That behaviour has a pre-existing race — GitHub keeps
one pending run per concurrency group, so a newer dispatch can replace a pending one — and this
change neither creates nor fixes it; the markers are not redesigned here. Keeping the existing
concurrency group (`release-pr-${{ inputs.base }}`) means auto dispatches (empty base) and sync
dispatches (the parsed base) land in different groups, so they cannot replace each other's pending
run; if they do target the same version, the create-only branch push lets exactly one run create
`release/<version>` and the other fails there without opening a PR. The winner is not guaranteed to
leave a PR either, because `open-pr` is a separate job that can fail after the push. The outcome of
that race can therefore be a pushed branch with no PR, which is the existing recovery case: delete
`release/<version>` and dispatch Release PR again (it refuses an existing branch). The sync's
marker pass can look up a branch a marker names, but after the dispatch is accepted the marker is
removed, so this orphan has no marker and no open PR: the sync does not enumerate release branches,
cannot find it, and the recovery is manual. The race is not new; this change documents it rather
than promising that the winner always leaves a PR.

### Invariants (unchanged, and now also enforced on auto)

- One version per release, in lockstep across the core packages (`sync core`).
- A channel may not be demoted for the same `X.Y.Z`: rc → beta refused, stable → rc refused, and
  nothing is released as a pre-release once the stable `X.Y.Z` exists (`regressionProblems`).
- Forward-only across channels and tags, no reused tag, no build metadata, 128-character image tag
  limit (`checkTag`).
- The published-version rules (npm tag, image tags, promotion order) are untouched.

## Decided

1. **Default mode: `auto`.** `explicit` stays for `1.0.0`, a chosen kind, or anything the commit
   log does not justify.
2. **Default channel: `stable`**, as today.
3. **`base` is explicit-only**: required in explicit mode, refused in auto mode before anything
   runs.
4. **Auto computes only the base**; the bump remains explicit and lockstep.
5. **No seed tag**; Cog's `0.0.0` fallback is the first baseline, and the first changelog covers all
   history.
6. **`docs:`-only cycles** are refused by auto (“nothing to release”); explicit can still release.
7. **The sync re-dispatches explicitly** with the version it parsed, never re-plans, and closes an
   obsolete release whose base is below a newer tag.

## Out of scope: backports

The decision record and `docs/releasing.md` say a base lower than the latest tag is accepted for
backports. That is not true in practice, and a manual route does not fit the gates either:

- `cog bump --version` refuses a target below the latest tag (or silently promotes a pre-release
  base), so the release PR cannot build the bump.
- `tooling/versions.ts` `checkTags` fails when a reachable `v` tag is newer than the manifests, so a
  backport bump merged into current `main` (where the newer release tag is reachable) would fail
  `check:versions`.

This change does not alter that policy: auto never produces a backport, explicit keeps today's
outcome (the plan passes, `cog bump` fails), and the contradiction in the record and guide stays
until a separate decision is made. That decision has two options — refuse a lower base up front and
amend the record/guide to say backports are unsupported, or build a dedicated backport route
(maintenance branch, tag policy, verification). Either changes the documented contract and is not
part of the auto work.

## Tests

- `tooling/release-pr-plan.spec.ts`: `autoBase` with an injected runner — one global line among
  package lines, `--pre` per channel, no global line (“nothing to release”), zero and multiple
  global lines, a counter that disagrees with `nextCounter`, a version carrying the wrong channel, a
  stable answer without a pre-release (no counter check), a non-zero exit, and a successful run
  whose stderr carries Cog's fallback warning (stdout alone is parsed; stderr is not fatal). The
  parser strips one leading `v`; a test pins that assumption to `tag_prefix = "v"` in `cog.toml`.
  `plan` — base refused in auto, missing base in explicit, the equal-to-manifest refusal, `1.0.0`
  from explicit only, and a lower base still accepted (the documented backport path, unchanged).
- `tooling/release-pr.spec.ts` (workflow shell): `prepare` outputs `base`, the `push` job's `BASE`
  comes from that output, the concurrency group, the `--mode`/`--base` command lines, and the body
  carrying the mode.
- `tooling/release-pr-sync.spec.ts`: both dispatch sites pass `-f mode=explicit`; the fake `gh`
  records `mode`; each supersession case is closed without a dispatch — the exact version already
  tagged, a newer rc of the same core, a stable of the same core, a newer release — and a
  still-current PR is regenerated.
- The scenario matrix runs **in CI against the pinned Cog 7.0.0**, not skipped: the `test` job
  installs it through the shared setup action (`cocogitto-version: "7.0.0"`) and the spec creates
  its temporary monorepo from `cog.toml`. Skipping it when Cog is absent would leave the parse this
  design depends on unverified. The prototype script used for this plan was
  `/tmp/opencode/auto-matrix.ts` (not committed).

## Rollout and undo

This touches the release path, so it lands with a way back:

1. Merge with the dispatch defaulting to `auto`; the first use is an rc, which exercises the parse,
   the counter and the body without a stable promotion.
2. Undo the dispatch: a one-line change of the `mode` input default back to `explicit` restores
   today's behaviour, and the sync keeps passing `explicit`.
3. If a run fails mid-way, delete `release/<version>` and dispatch Release PR explicitly for the
   same base/channel. The retry marker covers a dispatch that was never accepted; an unmarked
   orphan branch (pushed, then `open-pr` failed) is the manual case above.
4. No tag or publish is affected by a failed release-PR run: nothing is tagged until the PR merges
   and `release-tag.yaml` runs, and publishing still needs the `release` approvals.

## Open questions

- Print Cog's suggested base in explicit mode as a log line so the operator can compare? (Proposal:
  yes, one line, no behaviour.)
