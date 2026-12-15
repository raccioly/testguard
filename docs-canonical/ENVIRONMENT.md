# Environment

<!-- docguard:version 1.0.0 -->
<!-- docguard:status approved -->
<!-- docguard:last-reviewed 2026-09-20 -->
<!-- docguard:owner @raccioly -->
<!-- docguard:quality negation-load off — the environment is defined by absences: no required variables, no secrets, no network, no service. -->
<!-- docguard:quality passive-voice off — setup steps describe what is read and written, not who reads and writes it. -->

> Canonical. Code that contradicts this document is drift.

## Prerequisites

| Requirement | Version | Why |
|---|---|---|
| Node.js | >= 20.0.0 | `node:util.parseArgs`; CI also proves 22 and 24 |
| git | >= 2.24 (falls back cleanly when `--end-of-options` is unavailable; verified on Ubuntu 22.04 `git 2.34.1`) | worktree isolation, diffs, snapshots, patch ids |
| A test runner in the probed project | vitest, jest, Playwright or `node:test`; pytest or `unittest` for Python | vitest, jest and Playwright are resolved from that project's own `node_modules`; Python runs under pytest when the interpreter can import it, otherwise `unittest` |
| Python | >= 3.8 | to probe `.py` defenders, and to work on the PyPI wrapper in `testguard_cli/` |

TestGuard installs one runtime dependency (`ajv`). It needs no compiler, no
container, no service and no network access at run time.

## Environment Variables

None are required. All are optional overrides.

| Variable | Read by | Effect |
|---|---|---|
| `TESTGUARD_NODE_MODULES` | `probe`, `admit`, `sweep`, `replay`, `claims --check-anchors` | `node_modules` to link into the scratch worktree; same as `--node-modules`, which wins |
| `TESTGUARD_PYTHON` | `probe`, `admit`, `sweep`, `replay`, `claims --check-anchors` | Python interpreter for `.py` defenders; same as `--python`, which wins |
| `TESTGUARD_FAULT_WORKERS` | `probe` | How many faults to probe at once: a positive integer or `auto`; same as `--fault-workers`, which wins |
| `TESTGUARD_WORKER_BASE` | `probe`, `admit`, `sweep` | Non-negative integer added to the `TESTGUARD_WORKER` index that runner processes receive, so two commands on one machine hand out different indices |
| `TESTGUARD_SKIP_HOOK` | the pre-push hook `init` writes | Set to `1` to let one push through without a probe |
| `TESTGUARD_SCRATCH_DIR` | `probe`, `sweep`, `replay`, `admit`, `clean` | Existing, writable directory for every scratch worktree, temporary git index, runner report and runner temp directory; same as `--scratch-dir`, which wins. Missing or unwritable exits 2 before anything is written. Default: the OS temp directory |
| `TESTGUARD_TYPECHECK_WORKER` | `probe`, `claims --check-anchors` | Set to `0` (or `false`) to disable the in-process TypeScript LanguageService typechecker and fall back to spawning `tsc` |
| `TESTGUARD_CHANGED_REF` | `gate`, `sweep`, `status`, `brief`, `probe --changed auto`, the MCP tools | The reference a change is measured against; overrides CI and local Git detection |
| `GITHUB_BASE_REF` | `gate` | GitHub Actions pull requests: the base branch |
| `CI_MERGE_REQUEST_DIFF_BASE_SHA` | `gate` | GitLab merge request pipelines: exact diff base, needs no fetch |
| `CI_MERGE_REQUEST_TARGET_BRANCH_NAME` | `gate` | GitLab fallback when the diff base sha is absent |
| `CI` | runners | Set to `1` for every child process so runners use non-interactive output |

The tool sets `TESTGUARD_WORKER` (the index of the scratch tree), `PLAYWRIGHT_JSON_OUTPUT_FILE` and
`FORCE_COLOR=0` on the processes it spawns. It reads no secret, no token and no credential.

## Local Git Discovery

Without an explicit, environment or CI reference, TestGuard reads only local
Git metadata. On a feature branch it prefers the configured remote's symbolic
default branch, such as `origin/main`. If that ref is absent, it accepts the
branch's configured upstream only when the upstream branch name differs from
the current branch name. It never contacts the remote, never compares the
default branch to itself, and never treats `origin/feature` as the base of a
local `feature` branch; those ambiguous cases require `--changed`.

## Configuration Files

| File | Owner | Committed | Purpose |
|---|---|---|---|
| `testguard.claims.json` | you | yes | The claims and their faults |
| `testguard.ignore.json` | you | yes | Reviewable scoping, every entry with a reason |
| `.testguard/baseline.json` | tool, frozen by you | yes | The frozen debt contract |
| `.testguard/evidence.json`, `brief.json`, `gate.json` | tool | no | Regenerated per run |
| `testguard.config.json` | you | yes | Defaults for how this project's tests run (the keys stand for flags such as `--runner`, `--python`, `--node-modules`, `--fault-workers`) |
| `.docguard.json`, `.docguardignore` | DocGuard | yes | Documentation contract for this repository |
| `playwright.config.*` | your project | yes | Read as text to find `testDir`; never imported |
| `tsconfig.json` / `vite.config.*` | your project | yes | Read for path aliases when discovering defenders |

## Setup Steps

```bash
# Work on TestGuard itself
git clone https://github.com/raccioly/testguard && cd testguard
npm install
npm test                 # unit + conformance + fixture acceptance
npm run self:probe       # TestGuard probes its own claims; must exit 0
npm run test:install     # pack → install with prod deps only → run

# The Playwright fixture carries its own dependencies, deliberately
npm ci --prefix fixtures/known-answer-playwright

# Use TestGuard in another project
npx testguard-cli init       # skill, session-start hook, AGENTS.md section, gitignore lines
npx testguard-cli status --json
```

Documentation is governed by DocGuard: `docguard guard` validates this
repository against `docs-canonical/`, and the pre-commit and pre-push hooks run
it automatically.
