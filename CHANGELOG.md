# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- A one-line change outside the code a claim reaches no longer selects hundreds of claims in a scoped self-probe. 0.27.0 loaded the project's compiler through a computed `import()` in a module every command imports, so the import closure of every claim was indeterminate and any change selected it (a packaging-only change selected 195 of 404 claims and the scoped run hit its 25 minute limit). The compiler is now loaded with the project-anchored `require`, and a test holds TestGuard's own entry point to a complete closure.

## [0.27.0] - 2026-12-15

### BREAKING

- Removed the `sweep`, `concerns` and `replay` commands, `claims --annotate`/`--apply`, `scaffold --into`/`--from-document`/`--from-fix`, and the built-in `maven`/`gradle`/`karma` runners. A removed command, flag or runner exits 3 and names its replacement (`--runner-cmd ... --report-format junit` for JUnit runners).
- Options that a command used to ignore now print `warning: --<option> has no effect on <command>` on stderr and continue. They become an exit-3 error in 0.28.0. Extra positional arguments exit 3.
- `gate --changed` and `probe --changed` pass refs after `--end-of-options`. On a git without it, they fall back to `--` and refuse a ref that starts with `-`.

### Added

- `--claims` on `brief` and `baseline`, and `--quiet` on every command.
- A persistent in-process TypeScript `LanguageService` for `--typecheck`, with a fallback to the `tsc` CLI (no `createLanguageService`, `projectReferences`, or `TESTGUARD_TYPECHECK_WORKER=0`). Its program digest is project-relative, so `--typecheck` evidence is reused across runs, and it honors the type-check budget.
- The evidence validator refuses duplicate records with the same claim and subject (kind, id and file).
- CI holds every unit shard to a wall-time budget (`testguard.unit-budget.json`) and every job to a timeout. The weekly release never ships a breaking change as a patch (`.github/scripts/release-bump.mjs`).

### Changed

- `--warm-runner` is on by default for vitest 3 or later from the project's `node_modules` (`--no-warm-runner` turns it off). The first run of every measurement and the solo confirmation of a kill stay fresh processes, so a kill never rests on a warm run alone.
- vitest and jest defender sets share their later baseline runs after each set's own first run; Python runners keep one baseline per set. Clean scratch trees are reused across fan-out and solo confirmation, ignored residue included; serial re-measures get a fresh tree.
- `src/probe/probe.mjs` is split into `reuse-policy.mjs`, `preflight.mjs`, `measure-fault.mjs` and `scheduler.mjs`.
- CI runs DocGuard 0.53.0.

### Fixed

- Security and isolation: a fault file symlinked outside the scratch tree is refused; MCP refuses a request with a null id or no `jsonrpc`; git refs cannot inject options; Windows process trees are torn down and reported honestly.
- Import scoping: JSX/TSX apostrophes and templates, CommonJS exports, Python docstrings and PEP 420 namespace packages, and `REACHES_WITHOUT_IMPORT` false positives.
- Evidence written by 0.26.x with the `persistence-payload-unasserted` signal still validates.
- The conformance suite keeps its 113 invalid examples for kinds that still exist (`spec/conformance/invalid/`). Each is rejected for its own reason, at the path its name gives.
- A warm vitest process starts in the same private temp and data directory a fresh runner gets under `--scratch-dir`, so on Linux the API token vitest writes at startup no longer lands in the caller's home.
- The release's Homebrew sha256 pull request no longer stays blocked when GitHub creates its CI run late. The approval helper now keeps polling until the `pull_request` run of TestGuard CI exists for the head, approves it, and fails the job when none appears; the `workflow_dispatch` run alone never attaches the required checks.

### Removed

- The commands, flags and runners listed under BREAKING, the `.jules/` routines, and the cost-map refresh automation. The calibration schema and its Wilson validator stay in the spec.

## [0.26.7] - 2026-12-14

Automated weekly release — everything merged since `v0.26.6`.

### Changed

- chore: refresh the self-probe shard cost map (#369)
- chore: refresh the unit shard cost map (#368)
- chore(homebrew): sha256 for v0.26.6 (#367)


## [0.26.6] - 2026-12-07

Automated weekly release — everything merged since `v0.26.5`.

### Changed

- chore: refresh the unit shard cost map (#365)
- chore: refresh the self-probe shard cost map (#364)
- ci: the full self-probe runs in six shards, ceilings unchanged (Refs #261) (#363)
- test: per-claim cost review, ten faults measured against the one file that kills them (Refs #261) (#362)
- ci: self-probe shard weights from a committed script-written map, npm cache for every install (Refs #261) (#361)
- feat: escalation limited to tests that reach the fault, shared compile cache for vitest (Refs #261) (#359)
- ci: unit shards are packed by recorded cost, and each shard's budget follows from its cost (#360)
- test: a warm run starts from a clean process under seven vitest pool settings (Refs #260) (#358)
- fix: a project with a vitest globalSetup runs fresh under --warm-runner (Refs #260) (#357)
- feat: opt-in warm vitest runner, one long-lived process per scratch tree (Refs #260) (#356)
- feat: stop a faulted run at its first failing test (Refs #259) (#355)
- fix: a vitest 5.1 timeout is read as a timeout (takes the vitest 5.1.2 bump, supersedes #350) (#352)
- fix: halve the auto fault-worker count only when runners really load the CPU (#301) (#353)
- fix(deps): clear the OSV dev-dependency findings (#354)
- chore(deps): bump the all-actions group with 2 updates (#351)
- fix: list a native runner's tests once when the dirty tree is unrelated (closes #283) (#348)
- fix: CI compares removed claims with the merge base, not the tip of the base branch (#349)
- chore(homebrew): sha256 for v0.26.5 (#347)
- fix: large-repository pre-flight cost (#283), and a test timeout that scales with the machine (#346)


### Added

- **Ten faults of three of the costliest claims are measured against the one test file that kills them.** `TG-KILL-KIND-IS-RECORDED-FROM-ERROR-IDENTITY` (F2-F4, F6-F10), `TG-WARM-RUN-RULE-KEEPS-EVERY-MEASUREMENT-ON-A-FRESH-FIRST-RUN` (F5) and `TG-TEST-RUN-TEMP-IS-ONE-DIRECTORY-REMOVED-AT-END` (F1, F12, F14) gained fault-level `defendedBy`, chosen by probing each defender file alone per fault and taking the cheapest that kills (the same method as the per-claim ceiling fix). Every fault is still killed, and no claim, fault or defender was removed: the claim-level lists are unchanged, three faults of the first claim (F1, F5, F11) stay on all four files because no single file kills them. Run alone, the three claims cost 37.2, 59.1 and 38.1 s before and 26.4, 43.5 and 32.1 s after (32 s of 135 s on this machine). The other 17 of the 20 costliest claims already have one defender file or fault-level `defendedBy`, so the claim cost there is that file's runtime times its faults, which no list can narrow.
- **A vitest run split by project gave its first group less than the whole budget.** The groups share one budget, and each was charged for the time since the run started, including the first, so on a slow runner a millisecond passed before it started and its budget read 4999 of 5000 ms (`unit (20, 3/3)` failed once on PR #361, in a test that asserts the budget; 1 of 90 runs of that file failed on Linux Node 20 under load, none of 90 after). The first group now gets the whole budget and later groups what is left (claim `TG-VITEST-PROJECT-GROUPS-SHARE-ONE-BUDGET-THE-FIRST-GETS-IT-WHOLE`). The only other place that spends a budget across parts is this one.
- **The full self-probe's shard plan comes from a committed map of recent cost, not from the last artifact of main.** The plan balanced by whatever evidence the last `main` run left, in raw seconds, so a slow runner or a stale artifact moved claims between shards and the slowest shard was 12-20% above the mean (690 s of the 720 s ceiling on one run). `testguard.probe-costs.json` now holds each claim's cost, normalized by the speed of the shard that measured it and taken as the median over three or more recent full runs, with the defender sets each claim is measured with; `.github/scripts/refresh-probe-costs.mjs` writes it from the `selfprobe-shard-*` artifacts (`--prune` drops claims that are gone), never by hand. `shard-probe.mjs plan` reads it, so the split is the same on every run and no artifact is fetched. `test/probe-costs.test.mjs` fails when the map's evidence is more than 30 days old, when it names a claim that is gone, or when more than 5% of the claims have no weight (claim `TG-SELF-PROBE-SHARD-WEIGHTS-ARE-RECENT-AND-WRITTEN-BY-SCRIPT`). Leaving one run out of four and packing from the median of the other three gave a slowest shard 1.02-1.05 times the mean of the shards, against 1.05-1.09 as run; the first map is the median of three full runs after the compile cache and the narrower escalation (the walls of those runs were 622, 636 and 656 s for the slowest shard). The ceiling is unchanged.
- **A weekly workflow keeps both cost maps recent, and the plan stops on a map it cannot read.** `.github/workflows/refresh-costs.yml` runs on Mondays and on demand. It picks the last five successful full runs of `main` that still hold every artifact (`pick-runs.mjs`; fewer than three usable runs stops it with the count and changes nothing), rewrites `testguard.probe-costs.json` (`refresh-probe-costs.mjs`) and `test/shard-costs.json` (`refresh-shard-costs.mjs`) from them, and opens one pull request per changed map from a new branch (`open-refresh-pr.sh`: never main, held runs approved, `ci.yml` dispatched when none started). It holds only `actions`, `contents` and `pull-requests` write, pins every action by SHA, and uses no secret beyond the default token. The age test stays as the backstop. `shard-probe.mjs plan` now exits 1 with the file and the reason when the map exists but cannot be read, instead of planning by fault count; a missing map still plans by fault count. The shared cost code moved to `probe-costs.mjs`, which imports neither CLI (claim `TG-COST-MAPS-ARE-REFRESHED-WEEKLY-BY-PULL-REQUEST`).
- **CI installs read npm's cache.** Every job in `ci.yml` that runs `npm ci` now sets `cache: npm` on `setup-node`, keyed on the lockfile of every install the job runs (the root and the fixtures), and installs with `--prefer-offline`. A registry timeout (`EIDLETIMEOUT`) had failed the `static` job four times in one day. `npm ci` still checks every tarball against the integrity hash in the lockfile, whether it comes from the cache or the registry, so the supply-chain check is unchanged; a cold cache still reaches the registry. `test/ci-npm-cache.test.mjs` fails when a job that installs loses either setting or a lockfile from its cache key (claim `TG-CI-INSTALLS-USE-NPMS-CACHE`).
- **The unit suite's CI shards are packed by recorded cost, and each shard's budget follows from its cost.** vitest's own `--shard` hashes the file path, so the three shards got equal file counts and very unequal cost (one commit: shard 1 57-80 s, shard 2 89-114 s, shard 3 120-179 s), and `main` itself failed the shard 1 and shard 2 budgets. A sequencer (`test/helpers/cost-sequencer.mjs`) now takes the i-th of the shards packed from `test/shard-costs.json` (longest file first onto the lightest shard, integer arithmetic, ties by path: the same split on every Node version and runner). A file the map does not know is given the median cost; `test/shard-plan.test.mjs` fails when more than 5% of the files are unmapped or the map names a file that is gone, proves the three shards together are every test file exactly once, and proves the shards vitest runs are the shards the plan packed. The budgets are packed cost x the measured wall-to-work ratio x 1.15 plus 3 s startup, rounded up to 5 s (`.github/scripts/shard-plan.mjs` computes them in the job and fails when, for any Node version, they sum to more than 390 s or one is above 195 s). Everything is in normalized seconds: each leg times the self-probe cost gate's reference workload before and after its tests and divides its wall time by the speed factor (a leg without a usable factor fails with its own message); a leg is held to the 195 s per-shard cap alone, and each Node version is judged on the SUM of its three legs' normalized times against the sum of their three derived budgets, in the `test` job (a missing or unusable leg fails the version; the sum is never taken over fewer than three). The verdict is on the sum because one ratio per version cannot predict how a version's total splits across its shards (shards packed to equal file-seconds ran 88, 105 and 123 s, since a test file that starts processes of its own is not file-seconds), while the sum is steady (876, 886 and 864 s over the nine legs on three runs, about 1.2%). Detection limit: the gate now catches a total cost growth of about 15% per Node version, and a single shard that passes 195 normalized seconds; it no longer catches a small growth confined to one shard. Every run starts its longest files first (`sort` in the sequencer) and each test file runs in its own temp directory inside the run's, so no file sees another file's scratch entries. The map keeps a normalized median per file per Node major version: one packing for every version, each leg's budget from its own version. CI uploads each shard's JSON report (`shard-report-<node>-<shard>`), and `.github/scripts/refresh-shard-costs.mjs` writes the map from them (median per file over all reports); nothing in the map is edited by hand.

- **The sharded cost gate names the claims that are over the per-claim ceiling.** The log said only `per-claim-over-ceiling` for a shard; it now prints each claim with its normalized and raw seconds, fault count, runs and defender files. The two escalation and compile-cache claims of #261 had passed 100 s because every fault ran every file the claim names; each fault now names the smallest test file that kills it (`defendedBy` on the fault), which took them from 134 s and 101 s to 45 s and 31 s of raw probe time with the same faults and the same defenders.
- **The unit suite's CI shards are packed by recorded cost, and each shard's budget follows from its cost.** vitest's own `--shard` hashes the file path, so the three shards got equal file counts and very unequal cost (one commit: shard 1 57-80 s, shard 2 89-114 s, shard 3 120-179 s), and `main` itself failed the shard 1 and shard 2 budgets. A sequencer (`test/helpers/cost-sequencer.mjs`) now takes the i-th of the shards packed from `test/shard-costs.json` (longest file first onto the lightest shard, integer arithmetic, ties by path: the same split on every Node version and runner). A file the map does not know is given the median cost; `test/shard-plan.test.mjs` fails when more than 5% of the files are unmapped or the map names a file that is gone, proves the three shards together are every test file exactly once, and proves the shards vitest runs are the shards the plan packed. The budgets are packed cost x the measured wall-to-work ratio x 1.15 plus 3 s startup, rounded up to 5 s (`.github/scripts/shard-plan.mjs` computes them in the job and fails when, for any Node version, they sum to more than 390 s or one is above 195 s). Everything is in normalized seconds: each leg times the self-probe cost gate's reference workload before and after its tests and divides its wall time by the speed factor (a leg without a usable factor fails with its own message); a leg is held to the 195 s per-shard cap alone, and each Node version is judged on the SUM of its three legs' normalized times against the sum of their three derived budgets, in the `test` job (a missing or unusable leg fails the version; the sum is never taken over fewer than three). The verdict is on the sum because one ratio per version cannot predict how a version's total splits across its shards (shards packed to equal file-seconds ran 88, 105 and 123 s, since a test file that starts processes of its own is not file-seconds), while the sum is steady (876, 886 and 864 s over the nine legs on three runs, about 1.2%). Detection limit: the gate now catches a total cost growth of about 15% per Node version, and a single shard that passes 195 normalized seconds; it no longer catches a small growth confined to one shard. Every run starts its longest files first (`sort` in the sequencer) and each test file runs in its own temp directory inside the run's, so no file sees another file's scratch entries. and the map keeps a normalized median per file per Node major version: one packing for every version, each leg's budget from its own version. CI uploads each shard's JSON report (`shard-report-<node>-<shard>`), and `.github/scripts/refresh-shard-costs.mjs` writes the map from them (median per file over all reports); nothing in the map is edited by hand.
- **A bailed run that names no failure is measured again with every test, and the record that results can be written.** A runner that stops at its first failure can exit red with a report holding no failing test (vitest, when tests that run at the same time are still in flight). The fault is now measured again without the stop, as for an `exception-only` kill. When runs still disagree, the `flaky-defender` / `inconsistent-probe` record is valid evidence: the validator required a pass beside a failure, so a failed run naming no failing test next to a kill made the probe refuse to write its own evidence. Refs #261.
- **Vitest runs share a compile cache (#261).** On Node 22.1 and later every vitest process of one command, fresh or warm, shares one V8 compile cache in a directory under the scratch root, removed when the command ends and swept as an orphan when the command is killed. It is never read by a later command, so a changed instrument, resolver or runner cannot meet a stale entry, and V8 keys each entry on the source text, so a faulted file never meets the original's compiled code. Serial and with four fault workers, vitest projects ran 10 to 13% faster; jest (1%) and `node:test` (under 1%) gain too little, so they do not get it. A cache you named (`NODE_COMPILE_CACHE`) or disabled (`NODE_DISABLE_COMPILE_CACHE`) is left alone. The corpus mode `no-compile-cache` checks the answers are the reference's. Refs #261.
- **Escalation runs only the tests that can reach the fault (#261).** A survivor is no longer re-run against every test: the wider run is limited to the declared defenders, the tests whose import closure holds the faulted file and the tests that could reach it without importing it (they start a process, read source from disk or evaluate text), and it is the whole suite whenever that cannot be told (a computed import, a non-JavaScript test or target, a custom `--runner-cmd`, a setup file that loads the file). A survivor nothing else can run is not asked again (`escalationSkipped: no-test-reaches-target`). The record says how many tests were run and skipped (`detail.escalationScope`). A workspace package imported by name, a `#` subpath import and a symlinked package are followed; a built copy is a different file; an alias map or `moduleNameMapper` the reader cannot evaluate gives the whole suite. A test left out can only make the record name fewer undeclared killers: no verdict, gate exit code, kill kind or independence class reads that list (the `killed-by-undeclared-tests` reason, the brief's hint and the serial re-measure follow it). `--whole-suite-escalation` restores the earlier behavior, and the choice is part of the reuse key (`run.escalationScope`). Refs #261.
- **`--warm-runner`: serve vitest runs from one long-lived process per scratch tree (#260).** Opt-in on `probe`, `admit` and `sweep`, for vitest 3 and later resolved from the project and never with `--runner-cmd`. The first run of every measurement is a fresh process, so a kill never rests on a warm run alone; a fault that survives is measured with fresh processes only, as without the flag; the negative control and every re-measure tree are always fresh. A warm run the process cannot prove current is repeated in a fresh process and counted in `run.measurements.warmFallbacks`: the process hashes every module of every project's module graph before and after each run, invalidates changed ones by their real path (so a fault written through a symlink is seen), refuses a run whose graph holds another source than the disk, a configuration that changed, or a target that is not what the engine wrote, and a timeout, a load error, an unreadable report or a process that died is never used. A fault in a vitest or vite configuration file, or in a file it imports, always runs fresh. The choice is stored as `run.warmRunner`, every run records `process` (`warm` or `fresh`), and it is part of the reuse key; nothing is recorded without the flag. The client enforces the run budget itself and ends the whole process tree on expiry, cancellation or when the tree is released. On the corpus's five vitest subjects the answers equal the reference's (79 of 79 keyed faults right, 0 differential mismatches, serial). Measured on an 18-CPU workstation, medians of five against the base commit: one fault at a time, 23.2 s to 16.9 s on a 22-fault project of cheap unit tests and 44.7 s to 34.3 s on 29 faults of this repository's own claims; with `--fault-workers 4`, 17.7 s to 16.8 s and 28.6 s to 27.5 s (a worker already overlaps the starts, and a kill measured again alone is fresh by design). Flag off, the times equal the base. Specified in [GATE-SEMANTICS.md](spec/GATE-SEMANTICS.md) ("A warm vitest runner") and [RUNNER-ADAPTER.md](spec/RUNNER-ADAPTER.md); the corpus has a `warm-runner` mode and two tool mutants (a warm first run, and a warm process that serves stale modules). Refs #260.

### Changed

- **The full self-probe runs in six shards, not five.** Three full runs of main put the slowest of five shards at 648.2, 672.4 and 725.4 normalized seconds against the 720 s ceiling, and the third failed the gate. The plan was not the cause (paid cost within 3% of planned on 14 of 15 legs, reference drift under 4% on all 15); one leg ran 14% slow on every claim, a slowdown in the middle of the run. The ceilings stay as they are; `sharded.shards` in `testguard.cost-budget.json` goes from 5 to 6 (the matrix, the plan, the merge and the refresh follow from it), which takes the mean shard from about 628 s to about 523 s for about 22 s more job overhead per run.
- **A probe run stops at its first failing test (#259).** A run with the fault applied needs only one failing test to count as a kill, so it now asks the runner to stop there: vitest 3 and later (`--bail=1`), jest (`--bail`, with an injected reporter that writes the report jest no longer writes), pytest and unittest (after the first failed test, never at an unexpected success), and Playwright with one worker (`--max-failures=1`). node:test, Maven, Gradle, Karma and `--runner-cmd` run every test, as before. Baselines, the negative control and escalation always run every test. On every fault compared both ways the verdict was the same, but a stopped run cannot see a later timeout or a later killer test (see the known limits in the "Probe runs stop at the first failing test" section of [GATE-SEMANTICS.md](spec/GATE-SEMANTICS.md)). The faults compared: 85 on the fixtures, 88 on five corpus subjects for vitest, jest, pytest, unittest and Playwright, and 75 of this repository's own; 0 differences in verdict, reason or kill kind, and the same `--require-assertion-kill` result; the corpus runs used `--no-escalate`. A kill that the stopped runs show only as an exception is measured again without the stop, because the kill kind is recorded (`run.measurements.bailReruns` counts these). A stopped run is marked `bailed: true` in `detail.probeRuns`, the choice is stored as `run.bail`, and it is part of the reuse key. `--no-bail` (on `probe`, `admit` and `sweep`) runs every test. The saving is the tests after the first failure: 6.9% on a 30-fault slice of this repository's self-probe and under 2% (within noise) on projects of cheap vitest unit tests (medians of three, alternating with the base commit on `main`); one Playwright corpus subject took 164 s with the stop and 243 s without it (a single run each). Refs #259.

### Fixed

- **`--warm-runner`: what vitest keeps between runs in one process was audited (#260).** A test that changes a global, an environment variable, the working directory or a module's own singleton starts from a clean process on every warm run, under the default forks pool, `isolate: false`, one fork, threads, one thread, `vmThreads` and one worker with files in series (a new test compares each with the expected outcome and with a fresh process). A `globalSetup` in the root or in any project runs fresh (#357); a vite plugin's own counter is the one state the process keeps, and the fresh first run of every measurement exposes it.
- **`--warm-runner`: a project with a vitest `globalSetup` runs fresh (#260).** The setup runs once when the warm process starts, so a directory it made (this repository's own per-run temp directory) outlived the run in which a test removed it, and later warm runs of tests that write to the temp directory failed with `ENOENT`: 137 of 1255 faults of this repository's own claims were recorded as `mixed` kills instead of `assertion` kills (no verdict changed). The process now refuses such a project as a rule, every run is a fresh process, and it is not counted in `warmFallbacks`.
- **A vitest 5.1 timeout is read as a timeout (#350).** vitest 5.1 writes `TestTimeoutError: Test timed out in Nms.` (and `HookTimeoutError:`) where 5.0 wrote `Error:`, so a hung defender was read as an ordinary failure and counted as a kill. Both class names are recognized now, and the verdicts on 5.0 and 5.1 are the same. This pull request also takes the vitest 5.1.2 bump.
- **An idle test runner no longer halves the automatic fault-worker count (#301).** `auto` stays `min(4, floor(CPUs / 2))`, but it was halved whenever any other process looked like a test runner, so an idle watch mode or an editor's test server turned 4 workers into 2 on a quiet machine. The probe now measures each runner it finds (about 250 ms of `/proc/<pid>/stat` on Linux, `ps` CPU use on macOS) and halves only when runners at 10% of one core or more use at least 25% of one core together. A runner it cannot measure counts as busy, as before. The contention warning and the timeout note appear only for a busy machine; `run.contention` is unchanged and still lists every runner found. A width you choose is never changed.
- **The OSV scan passes with no ignored findings.** Twelve dev-dependency findings (cross-spawn 7.0.6, glob 10.5.0 and 13.0.x, minimatch 9.0.9 and 10.2.6) were fixed in the root and `corpus/js-jest-newsletter` lockfiles: cross-spawn and glob are updated to their patched releases, and an `overrides` entry takes glob to 14 and minimatch to 11 inside jest's own dependencies. Jest's tests and coverage still pass. The corpus `osv-scanner.toml` and its ignores are removed. None of these files is in the published package.
- **CI compares claims with the pull request's merge base, not the tip of the base branch (#347).** A pull request cut before a later merge to main (the Homebrew sha pull request waiting for its checks was the usual one) failed "no claim or fault removed without a reason" because the claims main gained after the fork looked removed. The check now uses `git merge-base HEAD origin/<base>`, so what the PR itself removed is reported as strictly as before.
- **A probe lists the project's tests once when something unrelated is uncommitted, not twice (#283).** The dirty-tree check lists what the runner would collect in your working tree, and the scratch tree (HEAD) listed it again, for the project runner and for each owning runner. The first listing now stands for the second when nothing that can change a listing differs: no uncommitted path a listing names or reads, no added, removed or renamed file a runner could collect, every listed file present in the scratch tree, the same configuration hashes there, and the same runner, version and engine. Anything unproven is listed again, as before, and `--ignore-dirty`, `--include-dirty`, `--in-place` and an explicit `--ref` are unchanged. This closes #283.
- **A test that spawns processes scales its timeout with the machine's current spawn cost (#283).** `test/ci-evidence-helper.github.test.mjs` timed out at a fixed 5 s when the machine was loaded (the same work took 6.7 s at a load average above 40 and about 0.4 s idle). Its bound is now the written 5 s stretched by the median cost of small spawns over their idle cost (at least 1, at most 20), through `test/helpers/scaled-timeout.mjs`.
- **Large repositories: the probe's pre-flight no longer repeats its work (#283).** A run with nothing uncommitted skips the watched-file set. A dirty fault target, declared defender or config file is refused as soon as it is known, before any runner is asked to list tests (on a 10,000-file repository with a native runner the refusal went from 28 s to 0.2 s). Defender globs, import discovery and the blast radius are resolved from one file index per command and once per target, not once per fault. `probe --verbose` prints what each pre-flight phase cost on stderr (`dirty-status`, `runner-discovery`, `defender-resolution`, `scratch-tree`, `extra-tree`, `first-runner`); the evidence is unchanged.

## [0.26.5] - 2026-11-30

Automated weekly release — everything merged since `v0.26.4`.

### Changed

- feat: maven, gradle and karma adapters, and adapter-supplied fault producers (#329 part 3, #333) (#340)
- chore(homebrew): sha256 for v0.26.4 (#344)


## [0.26.4] - 2026-11-30

Automated weekly release — everything merged since `v0.26.3`.

### Changed

- fix: older bugs #231, #273, #274, #282 and #300, with #221 and #301 verified (#342)
- docs: specify an Apex runner adapter and the checks a real org must confirm (#335) (#341)
- feat: a JUnit XML report reader and the published runner adapter contract (#329, parts 1 and 2) (#339)
- fix: finish #331, #332 and #334 (unsupported-language discovery, --test-glob, Jest runner-native discovery) (#338)
- fix: five field-report defects in tsconfig parsing, gate, runner-cmd, scaffold and jest discovery (#330 #331 #332 #333 #334) (#337)
- fix: clear the four DocGuard 0.49 strict findings and run DocGuard 0.50 in CI (#336)
- docs: plain-language rewrite of the user docs (light STE100) (#328)
- chore(homebrew): sha256 for v0.26.3 (#327)


### Added

- **A JUnit XML report reader and a published runner adapter contract (#329).** `--report-format junit` (or `"reportFormat": "junit"` in `testguard.config.json`; default `jest`) reads the report of a `--runner-cmd` as JUnit XML, one file or a directory of `.xml` files at `{out}`: Maven Surefire and Failsafe, Gradle, `pytest --junitxml`, `karma-junit-reporter`, `sf apex run test --result-format junit`. No converter to write. A `<failure>` or `<error>` is a failed test, `<skipped>` is neither passed nor failed, a suite with errors and no test case is a load failure, and an empty, truncated or non-JUnit report is an `error`, never a pass. A failure is an assertion only by its structured `type` (`org.opentest4j.AssertionFailedError`, `java.lang.AssertionError`, `junit.framework.AssertionFailedError`, `AssertionFailedError`, `AssertionError`, `System.AssertException`); with no `type`, only the exact class at the head of the message counts; anything else is an exception, and a timeout type never kills. The reader is `src/probe/runners/junit.mjs` (pure, no dependency). The format is recorded as `run.runner.reportFormat` on a `custom-command` runner (never for `jest`, so older evidence is the same record), is part of verdict reuse and of the test universe hash, and is refused without `--runner-cmd` (exit 3). The new `spec/RUNNER-ADAPTER.md` publishes the adapter contract (every export, its signature and when it runs), with the optional `sharedExternalState: true` (the engine probes one fault at a time in one tree, and the evidence records `run.faultWorkersSource: "runner"`) and `extensions` (the source extensions an adapter makes probeable), and `spec/conformance/runner-adapter.test.mjs` holds every built-in adapter to it.

- **Built-in `maven`, `gradle` and `karma` runners, an adapter `producers` export, and Java as claimable source (#329, #333).** `--runner maven|gradle|karma` runs a JVM or Angular project through its own build tool and reads the JUnit XML it writes, with no converter. `maven` and `gradle` take the project's `./mvnw` or `./gradlew` (else the tool on PATH), list `src/test/java` and `src/test/kotlin` tests by the Surefire default names, select a defender by its class (`-Dtest=<class>`, `--tests <class>`), run a defender in a module below the project with `-pl <module> -am` or `:module:test`, and read `target/surefire-reports`, `target/failsafe-reports` or `build/test-results/test` of each module. `karma` runs `ng test --watch=false --browsers=ChromeHeadless --include <spec>` under a generated Karma config that loads the project's config and forces `karma-junit-reporter` into a scratch directory. None is chosen by `auto`. The run is never optimistic: the report directories are removed before the build and only files written after it started are read, no report is an `error` (for a fault, `fault-invalid`), a defender with no suite in the reports is an `error`, and a failed build beside green reports is an `error`. Gradle runs with `--no-daemon --no-build-cache --continue` and `cleanTest`, so a daemon cannot outlive the run and an up-to-date task cannot stand in for one. When `auto` resolves nothing and the project has a `pom.xml`, a Gradle build file, or a Karma builder or dependency, the refusal names what was found and the flag that runs it instead of "npm i -D vitest". The adapter contract gains `producers` (the language's fault producers, looked up by source extension and only in a project that selects the adapter): the Java producers propose `if (x)` forced to `false` and `true`, a one-line null guard removed, `requireNonNull` removed, a returned literal changed, a boolean check made `return true;`, a boolean literal swapped and a parameter-derived argument swapped for `null` (reference-typed parameters only), so `scaffold X.java` and `sweep` stop saying "no producers" in a Maven or Gradle project; a Java draft prefills no `defendedBy` and says why. `gate`, `status`, `init` and `probe --changed` count `.java` and `.kt` as source when a `pom.xml` or Gradle build file is in the file's directory or above it (`BUILD_SOURCE` in `src/gate/languages.mjs`, read through `sourceClassifier`); without one they stay the `unsupported-language` gap. A JUnit test file is a test. `maven` and `gradle` are not owning adapters, so no other probe starts them. Run by hand once against a real Maven 3.10, Gradle 9 and Angular 22 with Karma 6.4 and headless Chrome, one small project each; the tests use fake `mvnw`, `gradlew` and `ng` scripts that write what those tools wrote. `scaffold --into` and `--fix` still accept JavaScript, TypeScript and Python only.

- **The `karma` runner runs the test target that `ng new --test-runner=karma` writes from Angular 21 (#329).** That target uses the `@angular/build:unit-test` builder with `"runner": "karma"`, and `ng generate config karma` sets `"runnerConfig": true`. The adapter refused it and told you to run `ng generate config karma`, which you already had. It now runs it with `--runner-config=<generated>` and reads the project's Karma config from `runnerConfig`. A unit-test target whose runner is not `karma` (the default is Vitest) is still not a Karma target.
- **A specification for an Apex runner adapter (#335), not built.** `spec/RUNNER-ADAPTER-APEX.md` fixes the deploy, run and restore cycle, the sandbox-only rule, the org state record that repairs a crash between deploy and restore, the report mapping and the evidence changes, and lists the eight things a real org must confirm before any code is written.

### Changed

- **User documentation rewritten in plain language.** The README, the root documents, the pages under `docs/`, the print brief and the pt-BR and es translations use short sentences, active voice and one term per concept. No command, flag, heading or fact changes. The brief's masthead now names the author, and `sync-release-version.mjs` accepts that form when it updates the brief's version.

- **No import cycle between `shared.mjs` and `discovery.mjs`.** The process-table reading and process-tree teardown (`processRows`, `terminateProcessTree`, `TIMEOUT_CLEANUP_WARNING`) moved to `src/probe/runners/process-tree.mjs`; `shared.mjs` re-exports them, so no caller changes. The canonical documents were reviewed against the code and corrected where they were wrong (layer rules, environment variables, write boundary, CI jobs, test-file list), and CI now runs DocGuard 0.50.0.

### Fixed

- **A Maven, Gradle or Angular fault that does not compile is named as one, from the real tools' output (#329).** A smoke run against Maven 3.10, Gradle 9 and Angular 22 showed three gaps. Gradle and the Angular CLI print a build error on stderr, and the adapters read only stdout. The esbuild-based Angular builders print `✘ [ERROR] TS1109: …`, which the Karma adapter did not read. A javac or TypeScript diagnostic did not match the parse-error wording, so it was `fault-invalid` with the reason `suite-failed-to-load`. The adapters now read both streams and the `✘ [ERROR]` lines, and the run's message is the compiler's line with the scratch tree taken out of the path (`src/main/java/demo/Discount.java:[6,33] illegal start of expression`). A compiler diagnostic (`File.java:[6,33]`, `File.java:6:`, `File.kt:6`, `TS1109`) gives the reason `replacement-does-not-compile`. The verdict does not change.
- **Escalation names the undeclared killer through a load error in an unrelated file (#282).** A test that failed by assertion in every escalation run now counts as an undeclared killer even when each run also had a load error in another file, which made the whole run an `error`. A load error that stops the killer's own file from running, a timeout, a run with no failing test body and fewer than N runs still prevent attribution. GATE-SEMANTICS rule 5 states the rule; the validator refuses `undeclaredKillers` over a timeout or a run with nothing failing.
- **The changed-file gate walks the repository once, not once per fault (#231).** `testguard gate --changed` resolved the declared defenders of every fault with its own walk of the tree (6,179 resolutions on one 28,216-file repository). It now takes one source-bound snapshot of the tree (`createInventory`, same walker, same skipped directories, same order, symbolic links still not followed), resolves every declared list and every discovery fallback against it, and computes each distinct list and each fault file once. Results are identical, fault overrides and the discovery fallback included. If the tree changes while the index is built, the gate stops with exit 2 and asks for a run on a settled tree, so it never reports a coverage that mixes two views of the repository.
- **A relative import that leaves the project directory makes the import closure indeterminate (#273).** `closure()` dropped a resolved file outside the project without a trace, so the closure stayed `complete` and smaller: `probe --changed` did not select the claim when that file changed and verdict reuse never saw it. It now records `unreadable-module` (the importing file and the specifier), the same as a workspace package outside the project (#268).
- **Defender discovery follows a workspace package named by a bare specifier (#274).** `relation()` treated `@scope/pkg` as an external package, so a claim on the package's own source whose only test imports it by name read `nocover`. It now resolves the package entry the way the closure does and follows the binding into it; an entry it cannot resolve is `defender-discovery-indeterminate`, never `nocover`. Rule 14 of `spec/GATE-SEMANTICS.md` says so.
- **`init` writes a generated-by header into the installed skill (#300).** The skill carries `<!-- generated by testguard <version>; regenerate with: testguard init --upgrade -->` directly after its front matter, ahead of the template marker, so a documentation checker can tell a tool wrote it. `init --upgrade` adds the header to an unmodified copy that has none; a copy that has it is current whatever release wrote it, so a version bump alone rewrites nothing, and an edited copy is still left alone. The regenerate command has one source (`REGENERATE_WITH`), shared with the pre-push block.
- A claim on a file in a language TestGuard cannot read imports in (Java, Apex and the other known languages) no longer reads as "defenders discovered by import". Its `NOCOVER` says `defender-discovery-unsupported (java): declare defendedBy`, in `detail.reason` and `detail.message`; the verdict is unchanged and still gates. `init` also prints a note, with no change to the exit code or the files written, when a project has files in such a language and no JavaScript, TypeScript or Python source (#331).
- **`--test-glob <glob>` (repeatable) and `"testGlobs"` in `testguard.config.json` name the tests of a `--runner-cmd` suite no built-in glob lists (#332).** Escalation under a custom command could only ask the adapter's JavaScript globs and the tests a claim declares, so for a JUnit, Apex or MUnit suite an undeclared test that kills a survivor was never asked. The files a glob matches (relative to the project, written with `/`; `node_modules`, build output and the scratch directory are never searched) now join the universe, in `probe`, `sweep`, `admit` and `replay`. The globs are part of the universe hash, sorted, so a new or changed glob re-measures and a run without them hashes as before. `--test-glob` without `--runner-cmd`, an empty glob, an absolute path, a backslash or a `..` segment exits `3` naming the glob. `replay` still relates a test to the reverted source by its imports, so a test in a language other than JavaScript, TypeScript or Python joins its universe and is never run. The `testGlobs` list is part of the config schema and the status `config.keys` enum.
- **Defender discovery asks Jest when the text cannot say (#334, layer 2).** When the project runner is Jest and a test imports through something the static layer cannot read (a custom `resolver`, `modulePaths`, a preset such as the Salesforce LWC one, a computed `moduleNameMapper`), TestGuard runs `jest --listTests --json --findRelatedTests <target>` in the project with the project's own Jest. The listed tests inside the project and the test universe are the defenders (runner-native discovery; the probe prints one `discovery: runner-native` line). A Jest run that fails, times out, prints something unreadable or is cut by the run limit (64 processes per probe) leaves the tests indeterminate with the reason in the `defender-discovery-indeterminate` message, never `NOCOVER`. Answers are cached per target file and discovery-config hash, so parallel fault workers share one process. A listed test that mocks a module through a name no static rule can place stays indeterminate. The evidence schema is unchanged: the engine is named in the message and the probe line, not in a new field.
- **A `tsconfig.json` or `jsconfig.json` with a comment or a trailing comma no longer stops the probe, and an `include` glob no longer drops the `paths` aliases (#330).** Discovery parsed it as strict JSON (exit 2 under every runner), and the alias reader removed `/**/` inside a string such as `"src/**/*.ts"`, so it silently lost every alias and a killed claim became `NOCOVER`. One string-aware JSONC parser (`src/util/jsonc.mjs`) now serves both readers.
- **A `tsconfig.json` or `jsconfig.json` that cannot be parsed no longer drops its aliases, and its parse error no longer blames dependencies (#330, rest).** The alias reader silently skipped such a file, so tests that import through `@app/...` stopped being defenders and a killed claim read `NOCOVER`. It now adds a catch-all alias rule with no target, as the Vite and Jest readers do, so the affected closures are `defender-discovery-indeterminate`, and the record message names the file (`unreadable config: tsconfig.json`). When runner discovery fails because a config file cannot be parsed, the error says so and no longer suggests `--node-modules` or `--in-place`.
- **Source in a language TestGuard cannot probe is a reported gap (#331).** A changed `.cls`, `.trigger`, `.java`, `.kt`, `.scala`, `.cs`, `.go`, `.rb`, `.php`, `.dwl`, Salesforce Flow or Mule XML file was filed as `non-source`, so `gate --strict` passed an Apex change and `status` read "0 of 0 source modules". `gate` now excludes it as `unsupported-language` (with a `language` id), prints one line per language, and `--strict` fails on it unless an ignore entry excuses it. `status` adds `surface.unsupportedModules` and `changes.unsupported` and prints an `unsupported:` line beside the supported denominator. The gate and status schemas, `GATE-SEMANTICS.md`, the validator and the conformance examples change with it. Defender discovery for these languages is not part of this change.
- **`--runner-cmd` on a suite no JavaScript runner lists is recorded and escalated honestly (#332).** The evidence named the fallback adapter (`vitest`, with its installed version) as the runner. It now records `run.runner = { "name": "custom-command", "commandHash": <sha256 of the parsed command> }` with no version and no source, and reuse needs the same hash (the adapter that reads the report is bound into the universe hash). The custom-command test universe now holds every file any claim or fault lists in `defendedBy`, so a JUnit, Apex or MUnit suite can escalate between the tests its claims name. When escalation is wanted but the universe has no test outside the defenders, the record says `detail.escalationSkipped: "no-test-outside-defenders"` and the console line shows `[escalation skipped: ...]`, instead of a `SURVIVED` that looks fully checked. Schema, validator, `GATE-SEMANTICS.md` and conformance cases changed together. `--test-glob` is not added: tests no claim declares are still outside a custom-command universe.
- `scaffold` no longer applies the JavaScript line shapes to files it has no producers for (#333). A `.java`, `.xml`, `.dwl` or other non-JavaScript/TypeScript/Python file now proposes nothing, writes no draft, and prints `scaffold has no producers for <ext>` with the right next step (write faults by hand, declare `defendedBy`), instead of `undefined` arguments, JSX "no longer rendered" faults, or a misleading "no test file imports this module". Exit stays 0; `sweep` reports the same reason for such targets.
- **Defender discovery follows Jest `moduleNameMapper` (#334).** A test that imports its subject through a mapped name (`require('c/price')`) was green under Jest but reported `NOCOVER`. TestGuard now reads a literal `moduleNameMapper` from `jest.config.*` and `package.json#jest` (`^prefix/(.*)$` to `<rootDir>/dir/$1`, exact keys, array values) as alias rules. A mapper it cannot evaluate (a variable, a call, a spread, an untranslatable regular expression, a custom `resolver`, `modulePaths`, `moduleDirectories`, `rootDir`, `projects`, a preset other than ts-jest, or a config that is not a literal object) makes discovery indeterminate instead of `NOCOVER`.

## [0.26.3] - 2026-11-23

Automated weekly release — everything merged since `v0.26.2`.

### Changed

- chore(homebrew): sha256 for v0.26.2 (#325)


## [0.26.2] - 2026-11-16

Automated weekly release — everything merged since `v0.26.1`.

### Changed

- chore(homebrew): sha256 for v0.26.1 (#323)


## [0.26.1] - 2026-11-13

Automated weekly release — everything merged since `v0.26.0`.

### Changed

- fix: five field-report defects in init, claims --check-anchors, --out and runnerCmd (#320) (#321)
- chore(homebrew): sha256 for v0.26.0 (#319)


### Fixed

- **`init --upgrade` no longer reads message text as a full probe on push (#320).** The advice "probes every claim on every push" now judges each simple command, not each line: an `echo` in an `else` or `then` branch, `testguard probe --help | grep …` and a comment are not runs. A command after `;`, `&&`, `||`, `|` or `&` is judged on its own, so `echo start; testguard probe` is still one.
- **`claims --check-anchors` no longer crashes or hangs on a large claims file (#320).** The mutated source of every fault was sent to the parser in one message; at about 6,600 faults that overran the string limit, and the throw left the parser process waiting for input forever. Faults now go in batches of at most 4,000,000 characters through fresh parser processes, up to four at a time per language, results in input order; each batch has 10 seconds, and any failure stops the other parsers, kills them all and ends as one `error:` line with exit 2 that says how many faults were checked.
- **`--out` naming a directory is refused before anything is probed (#320).** It used to run the whole probe, fail on the final rename and report "a bug in testguard". Every command that writes an `--out` document (and replay's `--calibration-out`) now exits 2 up front with `--out names a file, and <path> is a directory`; a path ending in a separator is refused too. New error kind `out-is-directory`.
- **A bare relative `--test-reporter` path in `runnerCmd` is named when the defenders fail to load (#320).** Node reads `--test-reporter=tools/x.mjs` as a package name, so nothing loads. When the path is an existing file under the project, the record's message ends with "Node reads `tools/x.mjs` as a package name; write `./tools/x.mjs`", and the configuration reference says a reporter file path must start with `./` or be absolute.

### Changed

- **`init` leaves a hand-written TestGuard section in `AGENTS.md` alone (#320).** A heading (levels 1 to 6, outside a fenced code block) that names TestGuard counts as the project's own section: `init` and `init --upgrade` append no second, managed one, report it as left as it is, and print the block it would have added to merge by hand. `--force` appends it. A mention in body text only is not a section.

## [0.26.0] - 2026-11-13

Automated weekly release — everything merged since `v0.25.0`.

### Changed

- docs: changelog entries for the 0.26.0 cut (#317)
- fix: a run ends within its budget plus a fixed 5 s grace (#310) (#313)
- fix: orphaned scratch trees and test temp directories no longer accumulate; testguard clean (#311) (#314)
- feat: testguard.config.json and probe --changed --explain (#315)
- fix: init leaves what the project owns alone; a hook git never runs is a finding (#312)
- ci: the sharded cost ceiling is per fault; the shard count has one home (#316)
- ci: the gallery reference runs once; compare-only modes are judged by the scorecard (#305) (#309)
- ci: corpus one Playwright mode per shard, shard list in one file (#305) (#306)
- chore(homebrew): sha256 for v0.25.0 (#308)


### Added

- **`testguard.config.json` holds how a project's tests run (#301).** The keys `runner`, `runnerCmd`, `python`, `nodeModules`, `typecheck`, `workers`, `faultWorkers`, `confirm` and `budget` become the defaults of every command, so a hook or a CI line is `testguard probe --changed` instead of a row of flags. A flag on the command line still wins; `--no-config` ignores the file. An unknown key or a wrong type is a usage error, never a silent default.
- **`probe --changed --explain` prints which claims a change selects and why, and probes nothing (#301).** One line per selected claim with its reason.
- **`testguard clean [--dry-run]` removes what interrupted runs left behind (#311).** Scratch trees and locks record their owner; `clean` removes those whose owner is no longer running on this host and never touches a live run. `probe`, `sweep`, `replay` and `admit` do the same before they start, and `status` reports leftovers as `orphaned-scratch`.
- **`init --pin` and `init --activate-hook` (#301).** `--pin` writes the exact `devDependencies` pin and the Dependabot or Renovate rule. `--activate-hook` makes the clone run the pre-push hook `init` wrote: it sets `core.hooksPath`, or writes a `.git/hooks/pre-push` that calls the tracked file when other hooks already live there.

### Fixed

- **A run ends when its budget does (#310).** A timed-out run is over at its budget and its teardown gets a fixed 5 seconds, sent as `SIGKILL` only, so a runner that ignores `SIGTERM` or leaves a child holding the output pipe no longer keeps the probe waiting far past the budget. `durationMs` is the time to the budget. A teardown that could not be confirmed is one warning line and stays a `timeout`; a timeout while other test runners were busy says so in its message. No verdict changes.
- **`--changed` no longer over-selects through a CommonJS export surface (#301).**
- **The unit suite and interrupted probes no longer fill the temp directory (#311).** Each test run works in one directory that is removed when it ends.

### Changed

- **`init` no longer edits `package.json` or the dependency-update config by default (#301).** It recommends the pin and writes it only with `--pin`: the pin leaves the lockfile out of date, and some projects forbid those files in their own rules. 0.25.0 wrote it unasked.
- **`init` leaves hand-written TestGuard hooks and edited `AGENTS.md` sections alone (#301).** A pre-push file that already runs TestGuard its own way gets no managed block (`--force` adds it); the block that would have been written is printed.
- **`init` reports a pre-push hook git would never run (#301).** It checks that the file is on the clone's active hooks path and prints the one command that fixes it.

- **The sharded cost gate is per fault, and the shard count has one home (#284, repository only).** The total ceiling is `perFaultSeconds` (3.0) times the faults in the merged evidence, so adding claims passes and a dearer fault fails; the slowest-shard ceiling is the wall-time guard (720 normalized seconds) and its failure says to add a shard. `sharded.shards` in `testguard.cost-budget.json` is read by `shard-probe.mjs plan` and, through its `indexes` output, by the CI matrix.

- **The Playwright gallery's reference runs once, in its own CI job (#305, repository only).** Modes that only compare with the reference run with `--reference-later` and the scorecard job compares them (`corpus/lib/deferred.mjs`): a missing reference, one of another subject or size, a comparison that never arrived, claim halves of `twice` that do not cover every fault exactly once, and a mode that applies with no shard are all failures. Modes that do not apply to a subject are recorded as such from `applies()`.

## [0.25.0] - 2026-11-12

Automated weekly release — everything merged since `v0.24.0`.

### Changed

- feat: the fast path converges; templates pin what they run (#293) (#298)
- ci: shard the unit suite three ways inside each Node leg (#304)
- fix: a dotted stem resolves in the import closure (Refs #301) (#303)
- fix: runner errors carry their message, foreign webServer note, slow-defender advice (#291) (#302)
- ci: scoped PR probe, one probe per release, release PR mergeability, AGENTS.md from the code (#294) (#299)
- chore(homebrew): sha256 for v0.24.0 (#292)
- test(corpus): PR 2 — seven subjects, subject-untouched, six mutants (#258) (#285)


### Changed

- **The corpus CI runs one Playwright mode per shard (#305, repository only).** The shard list is `corpus/shards.json`; the workflow builds its matrix from it and the scorecard fails when a planned shard delivered no scorecard. Per-shard timeouts come from measurements. No subject, mode or mutant was dropped.
- **The unit suite runs as three shards in CI (repository only).** Each Node
  leg runs `vitest run --shard=i/3` as a matrix, each shard with its own
  duration budget and a failure when it runs no test file. `static (N)` holds
  the once-per-Node checks; `checks (22)`, `test (20)` and `test (24)` gather a
  version's shards and static job from the run's job list, so the required check
  names are unchanged. `npm test` is unchanged for local use.

### Fixed

- **A dotted stem resolves (#301).** `./auth.config` is `auth.config.ts`: the
  import closure tried no candidates for a specifier whose last segment holds a
  dot, so it reported `unreadable-module` and every `--changed` run selected
  each claim through that file. With no exact file and no script fallback it now
  tries name plus each source extension and `name/index` plus each. An exact
  file still wins, `./x.js` still falls back to `x.ts`, a missing module is
  still unreadable.
- **`defenders-failed-to-load` carries the runner's words (#291).** The first
  informative error line reached `anchor.message` and stopped there, so 71
  records of a 6,613-fault field run said only `defenders-failed-to-load`. It is
  now `detail.message`. Every path that yields an `error` run names its cause: a
  suite or file that loaded nothing, an empty selection, an unreadable or
  missing report (with the exit status), a parser that returned no words (the
  runner's last stderr line), a merged run, pytest collection and node:test
  load errors. A Playwright run whose tests all pass but which reports an error
  (global setup or teardown, `webServer`, reporter) is an `error` with that
  line, not a pass. A ledger test lists every error path and its message source.
- **A server from another checkout is never evidence (#291).** Under
  `reuseExistingServer: !process.env.CI` a foreign server on the port makes
  Playwright refuse (`CI=1` reaches the config), and the record carries its
  "already used" line. A config that reuses a server regardless gets
  `subject-not-executed` with a `detail.message` that names the reused server
  (the port still listening after the run). The supported setup is in
  `docs/reference/languages-and-runners.md`; a fixture proves all three cases.

### Added

- **Speed advice `slow-defenders-dominate` (#291).** When one to three claims
  hold at least 10% of the recorded defender time at a median of at least 15 s
  per run (together at least 25%, on at least 20 claims and 600 s), `status`,
  `brief` and the end of a probe name each: claim, summed seconds, its slowest
  defender file with the median seconds per run and the run count, and what to
  do. Computed from recorded durations; thresholds written in
  `src/status/advice.mjs` and `spec/GATE-SEMANTICS.md`.

- **This repository's own CI uses the fast path, and a release probes once
  (#294, repository only).** A pull request probes only the claims its change
  can reach (`probe --changed`); `main`, the nightly run, release branches and
  any change to the probe, spec, CLI, claims file or workflow still probe every
  fault. The release pull request's full probe is stored as
  `release-evidence-<tree hash>` and `release.yml` verifies it instead of
  probing again. Publishing waits for the npm tarball to download, the scheduled
  release waits for the previous Homebrew checksum, and a release pull request
  that cannot merge now fails its workflow. `AGENTS.md` is rewritten from the
  code as it is.
- **The corpus gains seven subjects, a subject-untouched check and six tool
  mutants (#258, repository only).** Playwright, unittest, a symlinked source
  directory, a computed dynamic import with a mocked collaborator, a
  three-package workspace in npm and pnpm layouts, vitest `test.projects`, a
  vitest config that imports `vite`, ignored build directories holding
  package copies, and a worktree whose `node_modules` entries link into
  another checkout's install. Every probe is now bracketed by a snapshot of
  the measured repository (git status, tracked-file hashes, every
  `node_modules` level), and any difference is a critical failure; every
  mode also checks the subject's install is unchanged. New keyed cases: the
  `mixed` kill kind, `defenders-failed-to-load`, Playwright timeouts,
  `--changed` over a docs-only commit, and the automatic fan-out width
  compared with a serial reference. `bench/README.md` documents running a
  project outside the repository through the same harness. It found #282.

### Changed

- Two probe commands on one machine no longer hand out the same `TESTGUARD_WORKER` (#293). Each command offsets its indices by `TESTGUARD_WORKER_BASE`, or by 100 times a slot it holds under the scratch root while it runs. A lone command still starts at 0.
- A fan-out reuses the baseline phase's scratch trees for its faults when `git status` shows each tree exactly as it was created (#293). On a generated 10,000-file repository with four fault workers, a probe created 5 trees instead of 8, and its mean time over three runs dropped from 20.0 s to 15.9 s.
- The pre-push block survives version skew (#293). It checks `testguard --version` first, and a binary older than the version the block needs (0.25.0) lets the push through with one line naming both versions and how to install. Only exit 1 (unproven) and exit 2 (could not evaluate) refuse a push; exit 3 (a usage error) lets it through with one line. `TESTGUARD_SKIP_HOOK=1` skips the hook. A usage error now prints one line and `Run 'testguard --help' for usage.` instead of the whole help.
- The pre-push hook never starts a full probe (#293). `probe --changed auto --when-no-base <full|skip|fail>`: when no base can be resolved, `skip` (what the pre-push block now passes) prints one line and exits 0 without measuring or writing anything, `fail` refuses (exit 2, error kind `no-base`), and `full` (the default) keeps probing every claim and says so in its first line. A base that was found but cannot be measured still exits 2.
- Templates pin what they run (#293). The pre-push block runs an installed TestGuard only. If none is found, it prints how to install the exact version that wrote the block and lets the push through, without any npx fetch (#301). The GitHub and GitLab CI templates run the project's installed TestGuard, else exactly the version that wrote them. Nothing runs `testguard-cli@latest`. Actions are pinned by commit SHA. With a `package.json`, `init` adds `testguard-cli` at that exact version to `devDependencies` and writes a Dependabot rule (or a Renovate rule) so each release arrives as a pull request. The MCP snippet is pinned too. Any floating version in a hook or CI file is reported (`floating-version`, through `hook-outdated` advice). Template 3: `init --upgrade` rewrites 0.24.0's unedited blocks.
- `probe --changed` no longer under-selects a claim with discovered defenders (#297). Such a claim is now selected when one of its discovery inputs changed: a candidate test file or a file a candidate imports, found now or recorded in its evidence. It is also selected when discovery cannot be followed. The reason is `discovery` in `run.scope.changed.matchReasons`.
- `--typecheck` records `run.typecheck.programDigest`: a hash of the tsconfig, the resolved configuration, and every file `tsc --listFilesOnly` lists, with packages keyed by name and version (#293). Reuse and convergence compare it instead of type-checking every carried fault again. When the digest differs, nothing is reused or carried, even a fault the change did not touch. Evidence from 0.24.0 has no digest, so its faults are re-checked one by one, once.
- `probe --out <file>` no longer refuses a file an older TestGuard wrote under rules since tightened, such as a 0.23 fan-out without `alone` marks (#301). Nothing is reused from it, and every fault is measured again.
- The fast path converges (#293). A `probe --claim` or `probe --changed` run whose selection is determined now updates `.testguard/evidence.json`. The records it measured replace the old ones. Every other record is carried forward only when the probe finds its recorded inputs unchanged in the tree it probed, and it is marked `carried: "inputs-match"`. A record whose inputs changed is kept as it was and marked `carried: "inputs-changed"`. It is never reuse and never current: `run.reuse` counts it as `stale` (measured + reused + stale is the record count), `status` lists it stale, its claim reads `could-not-verify` / `inputs-changed`, `baseline` refuses the document, and both policies are `unavailable` while it is there. The output says why such a record can exist when the selection was sound. So after `probe --changed` covers a change, `status` is fresh and `next` no longer asks for the full probe. Provisional runs (`--confirm` below 3), runs cut by their budget, `--ref` and `--no-reuse` runs, and runs with an `--out` elsewhere still write `evidence-partial.json`, and each says why. A tool-version or configuration change carries nothing. `--no-reuse` also disables carrying. Run ids now have millisecond resolution (`run-20261112T153612123`), so a scoped run that starts within a second of the probe it carries from gets a different id.

## [0.24.0] - 2026-11-12

Automated weekly release — everything merged since `v0.23.1`.

### Changed

- Fast by default: auto fault workers with a solo-confirmation guard, the fast path in hooks, CI and agent docs (#275)
- chore(homebrew): sha256 for v0.23.1 (#288)
- fix: workspace links run the probed tree and reach the import closure; TS/CJS export forms; verdict order (#276)


### Changed

- **Fast by default (#270).** `probe` now runs `--fault-workers auto`: half
  the CPUs, at most 4, one on a one- or two-CPU machine, halved when other test
  runners are already busy. `--fault-workers <n>`, `TESTGUARD_FAULT_WORKERS`
  and `--serial` override it, and `--serial` now also means one fault at a time
  (it used to mean only one runner worker, which was already the default).
  The evidence records how the width was chosen (`run.faultWorkersSource`,
  and `run.cpus` for auto). The library `probe()` still defaults to one.
  To get the old behavior back: `probe --serial`, or
  `TESTGUARD_FAULT_WORKERS=1`.
- **A fan-out never reports a kill that did not happen.** Every kill measured
  beside other faults rests on at least one probe run with no other fault in
  flight (`probeRuns[].alone`), taken after the fan-out in a tree of its own.
  A run alone that passes where a contended one failed marks the defender
  set **not parallel-safe** (`detail.notParallelSafe`, and a warning naming
  its files): the fault, and every kill in that set, is measured again alone.
  So is a set whose baseline was red beside other sets and green alone. A
  suite that binds a fixed port no longer turns into false kills. A record
  measured beside another fault is never reported `fault-invalid` (apart from a
  type-check refusal), `unverifiable`, or from a run whose outcome is `error`:
  it is measured again alone (#287: a dev server on one fixed port turned two
  kills into `fault-invalid` at `--fault-workers 6`). The guard's
  cost is in `run.measurements` (`aloneConfirmRuns`, `aloneConfirmMs`,
  `remeasuredFaults`, `remeasureMs`). Contended `killed-by-undeclared-tests`
  attributions and `suite-failed-to-load` are re-measured alone too.
- **A fan-out stands in for a fan-out of any width** in verdict reuse, so a
  laptop at 4 and CI at 2 share evidence. It still never stands in for a run
  that asked for one fault at a time.
- **`probe --changed` and `--claim` also reuse the last full probe's
  verdicts** (the canonical `.testguard/evidence.json`), under the same reuse
  rules. That is what makes a pre-push probe of a small change cheap.
- **The pre-commit `testguard-probe` hook runs `probe --changed auto`**, not a
  full probe on every push. Keep the full probe for a nightly job.
- **The GitLab component's merge-request job probes the change** (new input
  `changed`, default `auto`; empty probes every claim) and caches
  `.testguard/evidence.json` between pipelines. Pipelines on the default
  branch still probe every claim.
- **The agent instructions follow the fast loop.** The skill and the
  `AGENTS.md` section `init` writes state it as commands — `probe --changed
  auto` after a change, `--claim <ID> --confirm 1` while writing one test, the
  full probe only when asked or nightly — and point at `init --upgrade`
  instead of `--force`. The README has a "Make it fast" section;
  `docs/guides/performance.md` opens with a decision table and a "Why is this
  slow?" checklist; troubleshooting covers slow probes and failures that only
  happen beside other probes; `docs/upgrade.md` covers this release and three
  ways to stay current (npx `@latest`, a pinned devDependency with a
  Dependabot or Renovate rule, Homebrew).

## [0.23.1] - 2026-11-12

Automated weekly release — everything merged since `v0.23.0`.

### Changed

- fix(discovery): package imports, in-repo symlinks and vitest projects no longer refuse real projects (#280)
- chore(homebrew): sha256 for v0.23.0 (#281)
- test(corpus): benchmark corpus with independent answer keys, harness, scorecard, tool mutants (#258, part 1) (#269)


### Added

- **`init` writes a pre-push block** that runs `probe --changed auto`, in
  `.husky/pre-push` when the repository uses husky, otherwise in
  `.githooks/pre-push` (enable with `git config core.hooksPath .githooks`);
  never in `.git/hooks`. It runs the project's install, then the repository
  root's, then a `testguard` on `PATH`, then `npx -y testguard-cli@latest`.
- **`init --ci github|gitlab`** writes a CI file: pull or merge requests run
  `probe --changed auto`, scheduled and manual runs run the full probe, and
  the evidence is cached.
- **Managed blocks and `init --upgrade`.** Everything `init` writes carries a
  template marker (`template=<n>` and the hash of its body). `init` reports,
  with `~` lines, TestGuard blocks from an older template and every hook or CI
  line that runs `probe --serial`, a full probe on every push or a pinned older
  `testguard-cli`. `init --upgrade` rewrites the skill, the `AGENTS.md`
  section, the pre-push block and the CI file where nobody edited them (a skill
  written before markers is recognized by the hash of every shipped template),
  and reports the rest; `--force` replaces edited ones.
- **Speed advice.** `status` (new `advice[]` in the status document, schema,
  validator and conformance), the brief (`SPEED:` lines, a "Go faster" list in
  markdown) and the end of a probe say where a run leaves speed on the table:
  `serial-on-multicore`, `full-probe-where-changed-would-do`,
  `nothing-reused`, `hook-outdated`, each with the command to run. Read from
  files on disk only; it never changes `state`, `next` or an exit code.
- **The MCP `testguard_next_command` returns `loop`** — the fast loop as
  commands — and the status document's `advice`.
- **The GitHub Action has a `changed` input** for `probe` (`auto` or a ref),
  and its `evidence` output also names `evidence-partial.json`.
- **The self-probe cost gate is on elapsed time** (#284, repository CI only):
  normalized elapsed seconds at a recorded fault-worker count, ceiling 2270.
  Summed defender seconds rise under the default fan-out while the job gets
  faster, so they are printed and no longer gated; a run at another width, or
  with no elapsed time, fails closed. The per-claim ceiling is unchanged.
- **`TESTGUARD_WORKER`** (#287): every test runner process a probe starts gets
  the 0-based index of the scratch tree it runs in, so a suite that needs a
  port of its own can derive one (`8787 + TESTGUARD_WORKER`) and stay parallel.
- **`"serial": true` on a claim** (#287, claims schema): its faults are probed
  alone after the fan-out, and the records say `detail.serialDeclared`.
- **`probe --changed auto`** finds the base offline: the CI base branch, the
  remote default branch, a differently named upstream, then the branch's own
  upstream (the commits not pushed yet). With none, it probes every claim.
- **A benchmark corpus with independent answer keys (#258, repository only, not
  in the package).** `npm run corpus` runs four subject projects (vitest with
  strict TypeScript, jest, pytest, a node:test workspace) under every probe
  mode and compares each verdict with a key derived by hand without TestGuard,
  with the serial reference run, and with transformed copies of the subject;
  `--tool-mutants` requires twelve deliberately broken builds to go red. It
  found #263, #264, #265, #266, #267 and #268.

### Fixed

- **A probe no longer writes into the user's `node_modules` (#279).** From a git
  worktree whose `node_modules` (root and per package) were symlinks to the
  main checkout's pnpm install, a `--runner-cmd` that ran pnpm in the scratch
  tree relinked through the levels the scratch tree borrowed (`.bin`, `.pnpm`,
  scopes, install metadata) and through a `node_modules` symlink an
  `--include-dirty` snapshot had captured, rewriting the main checkout's links
  to point into a scratch directory that was then deleted. Reproduced with a
  generated pnpm workspace (32 entries changed). Now no level a package
  manager may write is a link into the install: those directories are real in
  the scratch tree, their files are copies (pnpm's workspace state rewritten to
  name the scratch tree), links are recreated to their resolved targets, and a
  checked-out `node_modules` symlink is replaced. Each borrowed install is
  fingerprinted before and after the run; a difference refuses the run with
  the new precondition `install-changed`, naming the paths, and writes no
  evidence. `run.writeBoundary.installUnchanged` records the check. If an
  install was damaged by an earlier version, reinstall it (`pnpm install`,
  `npm ci`).
- **`probe --changed` no longer misses a claim that reaches a changed
  workspace package through its `node_modules` link (#268).** It was
  unsound: a change to `packages/geometry` selected only geometry's own claims,
  and the planner claims whose defenders import `@scope/geometry` kept their
  old verdicts for code that had changed. A bare specifier that names a
  workspace package (declared by `workspaces` or `pnpm-workspace.yaml`, or a
  `node_modules` symlink into repository source) is now followed into the
  package like a relative import, so the same change also refuses **verdict
  reuse**: before, a workspace change that kept the live baseline green but
  changed a kill was carried forward. A workspace package outside the project
  directory, or one whose entry cannot be resolved, makes the closure
  indeterminate (`unreadable-module`), and an indeterminate closure is selected
  whenever anything in the repository changed, not only in the project. A link
  out of the repository and an installed package stay outside the closure.
- **A fault in a workspace package defended by a sibling package is measured
  (#263).** The scratch worktree borrowed the main tree's `node_modules`, whose
  workspace links resolve to the ORIGINAL checkout's package, so the defender
  ran unmodified code and every such fault was `unverifiable` /
  `subject-not-executed`. Each scratch tree (the fan-out's and the serial
  re-measure's included) now points every link into repository source at its
  own copy of the package, in the root install and in each package's own
  `node_modules`, for npm, yarn and pnpm layouts, without writing into the
  shared install (a read-only one works). A package's ignored build output
  (`dist/`) is linked from the source package. A link to repository source the
  scratch tree does not contain refuses the run with the new precondition
  `workspace-link-outside-tree`, naming the link.
- **An ignored build directory no longer makes `probe --changed` select
  every claim (#272).** Closures were computed on the working tree, whose
  git-ignored deployment bundle held copies of third-party Python packages;
  indexed as project modules they led into computed imports and made every
  closure indeterminate, so a docs-only change selected 20 of 21 claims while
  the scratch tree saw complete closures. Closure discovery (the Python module
  index, the JavaScript resolver and the hashed manifests) now counts only files
  git tracks, plus untracked non-ignored files under `--include-dirty`, so
  `probe`, `--changed`, `status`, `gate` and the origin-policy freshness check
  agree on a claim's closure for the same commit. `run.scope.changed` gains
  `matchReasons`: why each claim was selected (`file`, `glob`, or
  `indeterminate` with the first issue).
- **The verdict order between `nocover` and an invalid anchor is specified
  (#265).** `GATE-SEMANTICS.md` now states the fixed order of the checks and
  that `nocover` precedes an invalid anchor (the worse finding, whose repair is
  needed either way). The tool already behaved this way; the validator now
  rejects a record that reports `anchor-missing` or `anchor-ambiguous` for a
  fault with no resolved defender.
- **A vitest alias written `fileURLToPath(new URL('./src', import.meta.url))`
  no longer refuses the whole probe (#264).** Discovery read the string
  `'./src'` as a module, hashed `src/index.ts` as a config dependency and
  refused (exit 2) on its first aliased import. A string naming a directory is
  now never read as a module, and an aliased import in a setup file is followed
  through the project's alias. The alias reader evaluates the common path
  expressions (`new URL`, `fileURLToPath`, `path.resolve`/`join`/`dirname`,
  `__dirname`, `import.meta.dirname`, `process.cwd()`, a top-level `const
  root = …`) from the config's tokens; an alias it cannot evaluate makes the
  closure of the files that use it indeterminate instead of being dropped
  (dropped, its specifiers read as packages, outside the closure), and an alias
  map it cannot read at all does the same for every bare specifier.
- **Ordinary TypeScript and CommonJS export forms no longer turn reuse and
  `probe --changed` off (#266, #267).** `export interface` and
  `module.exports = { Name: define() }` marked the module `unsupported-syntax`,
  so every importer's closure was indeterminate: nothing was reused and
  `--changed` selected every claim. The export reader now reads type-only and
  ambient forms (`export interface`, `export type`, `export declare`,
  `export as namespace`, `export type { … } from`), `export enum`,
  `export const enum`, `export namespace`, `export abstract class`,
  decorators, generator functions, several declarators, destructuring
  declarations, and CommonJS object-literal exports whose values are calls,
  literals, functions, methods, `require()` or an imported namespace's member.
  A spread, computed key, accessor or a `require` hidden inside an expression
  stays uncertain. `import type from 'x'` (a default import named `type`) was
  read as type-only and left `x` out of the closure; it is now followed.
- **A vitest config that imports `vite` is probed again (#278).** Hashing the
  configuration that decides the test universe followed a bare package import
  into `node_modules`, read the package's module files and refused the run at
  1 MiB (`module config dependency vite exceeded 1048576 bytes`). An installed
  package (plain, hoisted, nested, pnpm's store, or a scratch tree's link to
  the source install) is now recorded by its name and the version in its
  `package.json`, never by reading its modules, and can never fail the run for
  size; the lockfile and manifests bind it as well. A package found where Node
  finds it, so an ESM-only package without a `require` export no longer reads
  as unresolved. A workspace package linked into `node_modules` from inside the
  project is followed like a relative import. Project files keep their size and
  count caps, and a cap refusal now names the file, the limit and what to do. A
  large data file a configuration names (a lockfile, a JSON list, a claims
  file) is hashed in chunks and not scanned, under its own bound, and a string
  literal longer than any path no longer refuses the run. Almost every vitest
  config imports `vitest/config` or `vite`, so the test universe hash of an
  existing vitest project changes once on upgrade: the first probe after it
  remeasures instead of reusing earlier verdicts.
- **Symbolic links inside the repository are followed (#199).** A configuration
  file or directory reached through a link is read when its real path stays
  inside the project, and refused by name when the link, a linked directory or
  a dangling link leaves it, or when links form a cycle. Containment is now
  decided on the real path, so a linked directory can no longer carry a plain
  file name out of the project either.
- **A vitest project with `test.projects` is probed again (#277).** `vitest list`
  prefixes each file with its project (`[ui] tests/ui/a.test.mjs`), which
  discovery read as a path. The listing is read as JSON (`--json=<file>`, vitest
  3 and later) or as text with the prefix parsed, and the project of every file
  is kept. A defender runs under each project that lists it, each run selected
  with `--project`, and the runs merge pessimistically: without it, vitest's
  path filter also runs another project's file whose path contains the
  defender's, and that file's failure would read as a kill. Project membership
  is part of the test universe hash; a universe without projects hashes as
  before.

## [0.23.0] - 2026-11-12

Automated weekly release — everything merged since `v0.22.1`.

### Changed

- fix: defects found by independent verification of 0.22.1 (#262)
- ci: normalize the self-probe cost ceiling by a reference workload (#255) (#257)
- chore(deps): bump the all-actions group with 6 updates (#230)
- chore(deps): bump @vitest/mocker and vitest in /fixtures/known-answer-playwright (#225)
- ci: bounds that follow the suite's size, not one runner's speed (#256)
- chore: bump DocGuard to 0.47.0 (#219)
- test: bring the suite back under its runtime budget (#254)
- chore(homebrew): sha256 for v0.22.1 (#253)


### Fixed

- **The self-probe cost gate no longer credits a runner that slowed down
  mid-run.** When the reference medians before and after the probe differ by
  more than `reference.maxDrift`, the speed factor is the faster reading, not the
  mean (170 ms then 320 ms turned 4588 normalized seconds into 3184 and passed a
  3600 ceiling). A stable run keeps the mean, and the output names the reading.
- **The cost reference is only valid on the runner class its baseline was taken
  on.** `testguard.cost-budget.json` records `reference.cpus` and
  `reference.platform`, `measure-reference.mjs` records the same for each
  measurement, and `check-cost-budget.mjs` fails closed with
  `reference-runner-mismatch` when they differ.
- **SIGTERM exits 143, not 130.** SIGINT stays 130 and SIGHUP is 129 (128 plus
  the signal number). Each prints `interrupted by <signal>; scratch trees
  removed` once on stderr, and the cleanup is the same.
- **Incompatible flags are exit 3 whatever the repository holds.**
  `probe --include-dirty --in-place` exited 2 (a precondition) while every other
  pair exited 3, the documented usage code; it, `--include-dirty --ref` and
  `--ref --in-place` are now refused before the claims file or the repository
  is read. Conditions that depend on the tree (no commits, an unresolvable ref,
  uncommitted fault targets) stay exit 2.
- **`--json` is one shape on every refusal.** `probe --json --claims /missing`,
  `--typecheck` on a tree that fails the check, a repository with no commits and
  every other exit 2, and every exit 3, now write one `error` document
  (`{schemaVersion, tool, error: {kind, message, exitCode}}`) to stdout; the
  message stays on stderr. Before, most of them wrote nothing to stdout, while
  an unresolvable `--changed` ref wrote a status document (it still does: read
  `error` first). Every `PreconditionError` now carries a kind from a closed
  set and the build rejects one without it. New schema `error.schema.json`.
- **A `--claim` or `--changed` run no longer tells you to repair a claim you did
  not select.** The status header is about the whole claims file and stays so;
  `run.scope.state` and `run.scope.next` are new and describe the selection
  alone, and the human output leads with a `scope:` line, then a `rest of the
  file:` line when the whole file says something different. Spec change:
  `status.schema.json`, `GATE-SEMANTICS.md`, the validator, a conformance
  example and three invalid ones.

## [0.22.1] - 2026-11-11

Automated weekly release — everything merged since `v0.22.0`.

### Changed

- feat(probe): --fault-workers also fans out baselines of independent defender sets (#237 follow-up) (#249)


### Added

- **`--fault-workers` also fans out baselines (#237 follow-up).** Baselines of
  independent defender sets, about half of all runs, now run side by side, one
  set per scratch tree, each set's runs in the order a serial probe asks for
  them, so run counts and records are the serial ones. A baseline that is not
  green N/N while another set was running is measured again alone, in a fresh
  tree, before any verdict uses it (`detail.baselineRemeasuredSerially: true`).
  Everything a fault decides before its baseline (hashes, anchor, reuse
  eligibility, `--typecheck`) is still decided first, in order, on the first
  tree.

## [0.22.0] - 2026-11-11

Automated weekly release — everything merged since `v0.21.0`.

### Changed

- feat(probe): --partial-on-budget writes what was proven and marks the rest not reached (#235) (#248)
- feat(probe): a declared write boundary: --scratch-dir, node_modules never written through (#239) (#244)
- feat(probe): --fault-workers probes several faults at once, each in its own scratch worktree (#237) (#245)
- feat(probe): --typecheck — a replacement that does not type-check is fault-invalid (#236) (#247)
- feat(probe): probe a change — --changed selection, run.claims[], external claims, claim-thin (#234) (#242)
- chore(homebrew): sha256 for v0.21.0 (#246)


### Changed

- **`probe --changed <ref>` now selects claims (#234).** It used to run every claim and only add
  change coverage to the `--json` status. It now probes only the claims the change reaches and writes
  `evidence-partial.json`; it refuses `--ref` and `--in-place` (exit 3). Callers that relied on a full
  probe plus change coverage should use `status --changed <ref>` or drop `--changed`.

### Added

- **`probe --partial-on-budget` writes what was proven and marks the rest not reached (#235).**
  With `--command-budget`, expiry no longer has to throw away the minutes already paid for: the run
  stops starting work, restores every tree, and writes a document where every fault fully measured
  keeps its record and every fault in flight or not started is `unverifiable` with reason
  `not-reached-within-budget` (it gates, and is never reused). `run.budget` is
  `{limitMs, exhausted, reached, notReached}` and the validator cross-checks it against the records.
  The document goes to `--out` or `.testguard/evidence-partial.json`, never the canonical file or a
  baseline (`baseline` refuses it). Exit `1` when the measured part already holds a gating finding
  (`--json`: `run.failureKind: "unproven+incomplete"`, `run.unprovenAtLeast` a floor), otherwise `2`
  (`incomplete`). Works with `--fault-workers`: every fault in flight is not reached. `probe` only
  (`sweep`, `replay` and `admit` refuse the flag); refused with `--require-origin`. Without the flag
  behavior is unchanged, message included. A child the budget itself killed at its cap is now the
  deadline, never a `timeout` verdict.

- **`probe --fault-workers <n>` probes several faults at once (#237).** Each
  fault in flight gets its own scratch worktree; the default 1 is the serial
  run exactly. Baselines are still measured once per defender set, alone,
  before the fan-out, and records keep claim/fault order. A `timeout` or
  `inconsistent-probe` measured beside other faults is measured again alone, in a fresh scratch tree,
  before it is reported (`detail.remeasuredSerially: true`). The evidence
  records `run.faultWorkers`; fan-out evidence is never reused by a serial
  probe. Refused with `--in-place`. `run.measurements.runnerMs` now charges
  overlapping runner invocations once (their union), which equals the old sum
  for a serial run.
- Scratch-worktree creation and removal take a lock keyed by the git common
  directory and kept outside the repository (stale when its owner pid is gone), so two probes of one repository
  cannot allocate or prune each other's trees. Git calls on scratch trees drop
  inherited `GIT_*` variables (a probe run from a git hook no longer reads the
  hook's `GIT_INDEX_FILE`) and disable prompts and fsmonitor.
- `probe --typecheck[=<cmd>]` and `claims --check-anchors --typecheck` (#236): a replacement that parses but does not type-check is `fault-invalid` (`replacement-does-not-typecheck`, first diagnostic in `detail.message`) before any test runs, so it spends zero test runs. The checker is the project's own `tsc --noEmit -p tsconfig.json --incremental` (never a bundled compiler; no new dependency) or a custom argv command. The unmodified tree is checked first: not clean is exit 2 naming the first diagnostic, and no evidence is written; a missing tsconfig, an unresolvable `typescript`, an unreadable configuration or a program with no project file is exit 2, never a skipped check; a file the checker never reads (`.py`, a `.js` the project does not check, a `.ts` outside the tsconfig) is `not-applicable`, never `clean`. One incremental build-info file per worktree is snapshotted after the baseline and restored around every fault, so one fault's diagnostics never reach the next. Evidence gains `run.typecheck: { commandHash, version }` (part of the reuse key; a reused record is re-checked once, with no test run, because type validity belongs to the whole program) and `detail.typecheck` (`clean`, `diagnostics`, `timeout`, `not-applicable`); a type check over budget is `timeout` (`typecheck-timed-out`). GATE-SEMANTICS rule 16, schema, validator and conformance cases ship with it, and `fixtures/known-answer-typescript` has hand-verified expectations.

- **Probe a change (#234).** `probe --changed <ref>` probes only the claims a
  change can have affected: a fault's target, a defender (named or discovered)
  or anything in their import closure differs between `merge-base(<ref>, HEAD)`
  and HEAD (or the working tree with `--include-dirty`). A rename selects
  through its old and new path, a deletion counts, a closure that cannot be
  followed selects the claim. Intersects with `--claim`; writes
  `evidence-partial.json`. `run.scope` reports `selectedCount` and
  `changed: {ref, outcome, files, matchedClaims, unmatchedFiles}`. Three
  outcomes are kept apart: claims selected; none selected (an explicit line,
  `selectedCount: 0`, exit 0, or exit 2 with the new `--fail-on-empty-selection`,
  no evidence written); and `undetermined` (ref does not resolve, no merge base,
  git failed or timed out: exit 2, nothing probed, never an empty change). Every
  git call on the path is a named site, failed in turn by the test suite.
  `--require-origin` refuses `--changed`, as it does `--claim`. `git.mjs`
  reports a timed-out call as such.
- **Results keyed by claim id (#234).** `probe --json` carries `run.claims[]`:
  `{id, result: proven | unproven | could-not-verify, faults: {total, killed,
  survived, nocover, unverifiable, faultInvalid, timeout, flakyDefender},
  reasons: [{faultId, verdict, reason?}]}`, derived by a pure function
  (survived or nocover → unproven; all killed and at least one → proven; else
  could-not-verify) that the validator re-derives and enforces.
- **External claims files are a supported contract (#234).** `--claims` may
  point outside the project for `probe`, `claims`, `admit` and `status`. The
  evidence records `run.claimsSource: {external: true, sha256}` and never the
  path; `status` reports `claimsSource` and omits `paths.claims`; nothing is
  written beside the file. `status` previously ignored `--claims`; `admit`
  took the claims file's directory for the project.
- **`claim-thin` (#234).** `claims` and `status` flag a claim with fewer than
  two faults, or whose faults share one class, as advisory `thinClaims`.

## [0.21.0] - 2026-11-10

Automated weekly release — everything merged since `v0.20.1`.

### Changed

- feat(probe): tell a kill by assertion from a kill by crash; --require-assertion-kill (#233) (#241)
- fix(probe): bind verdict reuse to the import closure, a live baseline and the instrument (#232) (#240)
- chore(deps-dev): bump vitest from 5.0.2 to 5.0.5 in the all-npm group (#229)
- chore(deps): bump fast-uri from 3.1.8 to 3.1.9 (#228)
- [jules:docs-drift] brief — remove unsupported flags from docs (#227)
- chore(deps-dev): bump vite from 8.3.1 to 8.3.4 (#224)
- chore(deps-dev): bump vite from 8.3.0 to 8.3.4 in /fixtures/known-answer-playwright (#223)
- [jules:docs-drift] probe — remove removed --changed flag (#220)
- chore(homebrew): sha256 for v0.20.1 (#218)


### Added

- `killKind` on every kill: each failed test is classified `assertion` or `exception` from structured error identity (never message wording), `testRun.exceptionFailures` sits beside `assertionFailures`, and a `killed` record carries `detail.killKind` (`assertion`, `exception-only`, `mixed`). The default verdict is unchanged: an exception the fault provokes still kills.
- `probe --require-assertion-kill` (and `admit`): an exception-only kill fails the policy, exit 1, verdict still `killed`. `status` and `brief` count exception-only kills as a named weakness.

- **A declared write boundary (#239).** `--scratch-dir <path>` (or `TESTGUARD_SCRATCH_DIR`) on `probe`, `sweep`, `replay` and `admit` puts every scratch worktree, temporary git index, runner report, sidecar reporter file and a private per-process temp and data directory under one existing, writable directory; missing or unwritable exits 2 before anything is written. The full list of paths TestGuard writes is in `docs/reference/configuration.md` and `docs-canonical/SECURITY.md`, with the plain statement that tests under probe run project code and are not sandboxed.
- `run.writeBoundary` in the evidence: `scratchDir` (`default` or `configured`) and `nodeModulesWritable`, a signal that never carries a host path.

### Changed

- `assertionFailures` is now assertion-only; a kill is `assertionFailures + exceptionFailures > 0`. Evidence written earlier has no `exceptionFailures` or `killKind` and reads as before; under the policy a kill with no recorded kind fails (unknown rounds toward unproven).
- Under `--require-assertion-kill`, an exception-only kill whose runner reported no error identity (a custom `--runner-cmd` without `failureDetails`) says so per kill: `reason: "kind-not-reported-by-runner"` (`testRun.kindNotReported`, `detail.killKindReason`).
- vitest and Playwright runs add an injected reporter beside the JSON one (a sidecar file in the temp dir) to read error identity; a custom `--runner-cmd` without `failureDetails` classifies every failure as an exception.

### Fixed

- **A read-only `node_modules` no longer breaks a probe, and is no longer written through (#239).** The scratch worktree's `node_modules` is now a directory of links into the install, so vite's config loader (`.vite-temp`), vitest's results cache (`.vite`) and any other tool cache write into the scratch tree. Before, they wrote into the shared install and a read-only one failed with `EACCES`. The dirty-tree test discovery in your own tree asks vitest 4 and later for `--configLoader runner` when the install is not writable. Git commands run with `GIT_OPTIONAL_LOCKS=0`, so a probe no longer rewrites `.git/index` while it reads status.
- **Verdict reuse no longer carries a kill over a red suite (#232).** Reuse
  compared only the target and defender files, so breaking a helper the target
  imports reused the old `killed`. Evidence now records
  `inputs.dependencyHashes` (the transitive project import closure of the
  target and every defender, plus root lockfiles, manifests and runner config;
  Python by module name, including ancestor `conftest.py`) and
  `inputs.dependencyClosure`. Reuse requires equal hashes and a `complete`
  closure; a computed `import()`/`require()`/`import_module()`, an unresolvable
  relative import or an over-limit graph makes it `indeterminate` (reasons in
  `inputs.dependencyIssues`) and that fault is probed every time. Before any
  record is carried forward its defender set runs once unmodified, shared with
  the baseline, so a red defender is probed in full; `run.measurements` gains
  `reuseBaselineRuns`. `status` staleness and the origin-policy freshness check
  apply the same closure and predicate. Evidence written before this change is
  re-probed once, and until then `status` reports each of its records as
  stale ("predates dependency hashing"). An indeterminate closure makes `--require-origin` policy
  `unavailable`.
- **Reuse names its instrument, and says how much it reused (#232).** Evidence
  records `run.instrument` (TestGuard version plus a digest of resolver alias
  sources and root runner config/lockfiles); evidence from another version or
  digest is never reused. `run.reuse: { reused, measured }` is in the evidence
  and in `probe --json`. `GATE-SEMANTICS.md` now states that a gate over
  authors who can write the evidence file must run `--no-reuse`.
- A `timeout` or `flaky-defender` record is never reused: like `probe-error`
  it describes the run's environment, and a green live baseline today does not
  make an old timeout the current answer. `status` reports evidence from
  another TestGuard version or configuration digest as stale, in one line.
- Spec documents are written atomically (exclusive temporary file, then
  rename): a run killed mid-write no longer leaves a truncated evidence file
  the next probe reads as prior evidence.
- The module lexer behind defender discovery now reads regex literals,
  numeric literals and template expressions containing quotes or nested
  templates; before, a module with `/'/` in it was unreadable and discovery
  through it was indeterminate.

## [0.20.1] - 2026-10-12

Automated weekly release — everything merged since `v0.20.0`.

### Changed

- chore(homebrew): sha256 for v0.20.0 (#216)


## [0.20.0] - 2026-10-11

Automated weekly release — everything merged since `v0.19.0`.

### Changed

- feat(spec): structured requirement references in source.ref (#214)
- docs(jules): note the Inactive-schedule quirk and the shallow VM clone (#213)
- chore(homebrew): sha256 for v0.19.0 (#212)


### Added

- Structured requirement references: a claim's `source.ref` may name the requirement it defends as `req:<spec-id>#<requirement-id>` (kind `spec`). A malformed `req:` reference, or one under another kind, now fails validation; every other reference stays opaque. The claim source is now defined once in `common.schema.json` (`$defs/claimSource`), and `requirementRef()` in `spec/lib/origins.mjs` parses the same pattern. Older readers accept the form as an opaque string. This is the format DocGuard's requirement anchors read to report the tests that cite a changed requirement as re-verified.

## [0.19.0] - 2026-10-11

Automated weekly release — everything merged since `v0.18.3`.

### Changed

- feat(automation): Google Jules routines with source-side backpressure (#207)
- fix: keep project git hooks off the scratch tree; make the suite hermetic (#206)
- fix: every defect the docs audit found — reuse, crashes, --python, init, CI templates (#210)
- chore(deps-dev): bump source-map-js from 1.2.1 to 1.2.2 (#209)
- chore(deps-dev): bump source-map-js from 1.2.1 to 1.2.2 in /fixtures/known-answer-playwright (#208)
- docs: a full docs/ tree, slim README, translations, and tests that keep them true (#205)
- chore(homebrew): sha256 for v0.18.3 (#204)


### Security

- GitHub Action: inputs reach the run step as environment variables instead of being pasted into the script, so a value containing quotes or `$(…)` is no longer executed as shell.
- The `pip` wrapper's `npx` fallback runs the CLI version matching the installed wheel instead of `@latest`, and refuses rather than run an unpinned CLI when it cannot read its own version.

### Fixed

- **Verdict reuse:**
  - A changed `--runner-cmd` invalidates reuse: the custom-command test universe hash binds the parsed command (only the hash is recorded, never the command).
  - Reuse requires the same recorded runner (name, version, source).
  - A record whose defenders failed to load is never reused, so fixing a broken environment always re-measures.
- `run.runner.source` is recorded for every resolved runner (`project`, `path`, `builtin`), not only for `node-test`. Origin-policy freshness compares it too.
- **Input errors no longer crash.** Each of these used to print "this is a bug in testguard" with a stack trace; now:
  - A malformed `--runner-cmd` is a usage error (exit 3) on `probe`, `admit`, `sweep` and `replay`.
  - `init --ci-evidence <anything but github|gitlab>` is a usage error (exit 3). It is checked before anything is written; it used to fail after installing the agent layer.
  - An unparseable or wrongly shaped `.claude/settings.json` makes `init` exit 2, naming the file and the JSON error, with nothing written.
  - A `testguard.concerns.json` that is not valid JSON or does not conform makes `concerns` and `sweep` exit 2, naming the file and the error. `sweep` used to aim at nothing and pass.
- **`--python`:**
  - A bare name such as `python3` is looked up on `PATH` instead of being resolved to `<cwd>/python3`. The same applies to `TESTGUARD_PYTHON` and `claims --check-anchors`.
  - `admit`, `sweep` and `replay` now honour `--python`.
- `baseline --json` prints a status document that validates. The `baseline` result is part of `status.schema.json` and is checked before printing.
- **`init`:**
  - It ignores `.testguard/sweep.json` and `.testguard/sweep-evidence.json`.
  - Re-running it adds only missing lines inside the existing block, and nothing to a `.gitignore` that uses `.testguard/*`.
  - Re-running it replaces any earlier TestGuard session-start hook in place, for the root and for subdirectory projects, and removes duplicates. A changed hook command no longer adds a second hook.
- **`fetch-ci-evidence.sh`:**
  - It finds the CLI the way the hook does (project, repo root, `PATH`) and works from any directory.
  - It reads the evidence the Action and the GitLab template actually upload, including `<dir>/.testguard/evidence.json` for subdirectory projects.
  - It never reads a leftover download.
- The brief labels a CLI run from the npx, pnpm dlx or bunx cache as such, not as "local install".
- **GitLab template:**
  - Artifact paths include the `dir` input, so a project in a subdirectory keeps its gate, evidence and brief artifacts. The provisional evidence file is kept too.
  - The install step no longer fails a project without an npm lockfile or a `package.json`.
  - `GIT_DEPTH` and the template's variables are scoped to its own jobs instead of the whole pipeline.
  - The header comment counts its jobs correctly.
- GitHub Action: the `evidence` output names the file the run actually wrote (`evidence.json` or `evidence-provisional.json`), or is empty when nothing was written.
- `gate --explain` lists `.py` among source extensions; the text is built from the gate's own list.
- `probe --cost` rounds sub-second durations. The probe summary prints the baseline sentence on its own line.
- **Contention warning:** it no longer tells an already-serial run to pass `--serial`. It advises waiting, lowering `--workers`, or the command's own concurrency, as fits the run.
- **Help text:**
  - `--json` is no longer promised to `mcp`.
  - `replay` no longer shows sweep's shape lines, and shows the `--max` default and the `--changed` alias.
  - `admit`, `sweep` and `replay` list `--runner`, `--runner-cmd`, `--node-modules` and `--python`.
  - `--python` and `--serial` describe what they actually do.
- `fixtures/known-answer-python/README.md` shows UNREACHED-001 as unverifiable (subject-not-executed), matching `expected.json`.
- `probe` and `replay` no longer run the project's git hooks on their scratch tree. `git worktree add` and replay's revert of a fixed file both trigger `post-checkout`, so a failing hook (Git LFS's whenever `git-lfs` is not on PATH, a husky or lefthook script) failed a probe that would otherwise have succeeded, and a slow one slowed every run. Hooks are disabled for those two commands only; filters, LFS smudge included, still apply. Claimed as `TG-SCRATCH-NEVER-RUNS-PROJECT-HOOKS`.
- The test suite no longer depends on the machine's global git config. Fixtures committed through it, so a global `core.hooksPath` or `commit.gpgsign=true` turned 142 tests red while CI stayed green. Fixtures now pin their own git options (`test/helpers/git.mjs`), and a new CI `hermeticity` job runs the suite under a deliberately hostile config. That job is what found the hook bug above.

### Changed

- `replay --calibration-out <path>` chooses where the calibration is written. The undocumented `replay --baseline` now exits 3 and names the new flag.
- **`testguard.ignore.json`:**
  - It no longer accepts `kind: "fingerprint"`, which nothing ever read; use a baseline.
  - `claim` and `fault` patterns must be exact identities (`<claimId>`, `<claimId>/<faultId>`); a bare claim ID used to excuse a whole removed claim through a `fault` entry.
  - `GATE-SEMANTICS.md` states that no ignore entry removes anything from a probe.
- Schema errors on a closed list name the allowed values.
- **GitLab template inputs are typed:**
  - `no_escalate`, `strict` and `post_note` are `boolean`; `confirm` and `budget` are `number`.
  - `severity` and `runner` declare their allowed values.
  - Write switches unquoted (`post_note: true`).
- The `runner` input descriptions in `action.yml` and the GitLab template list `node-test`.

### Documentation

- A `docs/` tree replaces the README-as-manual. It has a quickstart, installation for every channel, and an upgrade guide. Guides cover adopting TestGuard in an existing project, new projects, writing claims, AI agents, Python, monorepos, performance, replay, GitHub Actions, GitLab CI and pre-commit. Reference pages cover the CLI, languages and runners, configuration, verdicts, artifacts and MCP. There are also concepts, troubleshooting, FAQ and glossary pages. The README is now the front page and links into it with absolute URLs, so the links also work on npm and PyPI.
- `test/docs.test.mjs` derives facts from the code and fails when a page is missing one: a CLI command, a `--runner` value, an Action or GitLab input, a verdict, a status state or a schema. It also fails on a broken relative link or heading anchor.
- Release-sync now rewrites the version pins in the docs pages that show a pinned install, and in the `.pre-commit-hooks.yaml` consumer example (it read `v0.1.0`). A new test fails when any tracked file pins a release without being a sync surface.
- Fixed stale facts: the README status section (v0.5, "eleven commands" without `concerns`) and the schema counts in the README and CONTRIBUTING (there are fourteen). PRIVACY now names the `pip` wrapper's `npx` fallback and the opt-in GitLab note.
- Issue templates: a documentation template, and contact links to the docs, Discussions and private security advisories.
- Translations of the README and quickstart into Português (Brasil), Español and 简体中文 under `docs/i18n/`. English is authoritative; each translation names the release it came from and copies every code block byte for byte, and tests check both. The translated READMEs are release-sync surfaces.
- `spec/README.md` lists the `concerns` and `sweep` formats and no longer calls `authoring-input` CLI exposure pending. The exit-code table in `GATE-SEMANTICS.md` now sits under its own heading instead of under the origin-policy subsection.
- The `init --ci-evidence` helper's "not installed" messages point at the CI guides instead of a README section that no longer exists. `.agents/skills/testguard/SKILL.md` matches the shipped template again, and a test keeps it that way.
- Self-claim `TG-DOCS-COVER-THE-CLI`: a command or runner added without documentation is a fault `test/docs.test.mjs` kills.

## [0.18.3] - 2026-10-05

Automated weekly release — everything merged since `v0.18.2`.

### Changed

- chore(homebrew): sha256 for v0.18.2 (#202)


## [0.18.2] - 2026-10-02

Automated weekly release — everything merged since `v0.18.1`.

### Changed

- perf: use one fresh process for single-entry native probes (#200)
- perf: focus gate annotation and claim selection defenders (#198)
- chore(homebrew): sha256 for v0.18.1 (#197)


### Performance

- Eligible single-file native Node confirmations use one fresh process, avoiding a second process launch while preserving real CLI entry identity, ordinary tests beside `.only`, import and late-error refusals, budgets, and process cleanup. Discovery, multiple files and older runtimes keep the existing isolated route.
- Focus gate coverage, repeated claim selection and annotation ID bounds defenders on their relevant checks, retaining all original assertions in the mandatory acceptance suite and all fault recipes.

## [0.18.1] - 2026-10-01

Automated weekly release — everything merged since `v0.18.0`.

### Changed

- test: consolidate native runtime acceptance checks
- perf: isolate native admission mutation defenders
- perf: size bounded report buffers to observed files
- chore(homebrew): sha256 for v0.18.0 (#194)


### Changed

- Runner report and discovery-config reads reserve memory for the observed
  file size instead of the maximum allowed size, retaining the hard byte
  ceiling and checking file growth before parsing.
- Native-runner admission self-probes use focused defenders, preserving the
  fault recipes and full runner acceptance coverage while avoiding unrelated
  timeout and process-cleanup checks for each admission confirmation.

## [0.18.0] - 2026-10-01

Automated weekly release — everything merged since `v0.17.0`.

### Changed

- Merge branch 'main' into dependabot/github_actions/all-actions-d5b8684899
- feat: native Node probes with measured startup savings (#192)
- chore(homebrew): sha256 for v0.17.0 (#191)
- chore(deps): bump actions/cache


### Added

- Explicit `--runner node-test` support for plain JavaScript projects using
  Node's built-in test framework, with native entry-file discovery, fresh
  process confirmations and bounded structured reports. No runner is installed
  and existing automatic runner selection is unchanged.

## [0.17.0] - 2026-10-01

Automated weekly release — everything merged since `v0.16.0`.

### Changed

- feat: integrate adoption guidance and machine-safe probing (#189)
- chore(deps-dev): bump vitest from 5.0.1 to 5.0.2 in the all-npm group (#187)
- chore(homebrew): sha256 for v0.16.0 (#186)


### Added

- Unannotated scaffold defaults use unfinished `TODO-CLAIM-N` identifiers rather than file/function-shaped claim names. Allocation avoids supplied IDs; explicit IDs/annotations and existing evidence remain unchanged, while sweep pooling preserves distinct candidates.

- Read-only `scaffold --from-document <local-text-path>` and `--from-fix <full-commit-ID>` inspection, backed by the closed `authoring-input` report contract. Validation retains historical partition counts and rejects unsafe/private paths, inconsistent identities and optimistic verification labels. Stdout-only output emits no document text or claims; input inspection requires independent intent and is not verification.

- Explicit `scaffold <source...> --into <existing-draft.json> --claim <ID>` appends mechanically proposed faults while preserving supplied intent and existing faults. `--json` previews without writes; ordinary scaffold remains compatible. Draft updates use bounded admission, owned locking and private recovery, and refuse stale/unsafe inputs or unconfirmed writes rather than claiming verified coverage.

- Sweep keeps equal-basename and repeated-annotation drafts distinct before selection, assigning collision-free pooled claim IDs without changing fault content, metadata or defenders.

- New mechanical scaffold drafts declare `inferred` origin and ask for intended observable behavior from a requirement, ADR, bug or incident. CLI/status/skill guidance explains the source handoff without authenticating references or promoting annotations/tests into independent intent. Existing supplied scaffold metadata is preserved.

- Explicit `probe --require-origin <kinds>` checks declared origins on complete confirmed current-project probes, rechecks native universe and file bindings, and reports failed/unavailable policy without suppressing survivors through baselines or severity floors. Kinds do not authenticate independence; custom/static universes are unavailable. Offline status audits current declarations without certifying freshness; brief retains labeled recorded-run policy before caps and filtering.

- Candidate evidence/status/brief schemas accept a closed optional declared-origin policy result, with unsuppressed fault identities, refusal reasons, consistent states and probe exit codes. This is an audit contract, not authenticated independence.

- Claim sources share a closed origin vocabulary across claims and evidence, adding `doc`, `bug`, `incident`, `review` and `inferred`. Status reports current declared origins; evidence and briefs summarize all recorded origins before filtering/caps, separating distinct claims from records and reporting conflicting declarations. Human output labels these as unauthenticated declarations. Labels do not change default gates; origin policy requires explicit selection.

- Claims/status missing-source-link advisories identify distinct claim IDs and suggest read-only annotation preview without changing verification state, next action or exit codes; annotation-sourced claims retain their existing drift error.

- Explicit `claims --annotate` read-only file-header preview and `--apply` authoring for JavaScript/TypeScript and Python, with claim selection, bounded all-target admission, owned locking, private recoverable originals and truthful partial-failure reporting. Authoring JSON uses a closed `annotations` contract; placement is not verification or authentication of intent.

### Fixed

- Clarify that cold probes and changed discovery/configuration can require full verification; unchanged target and defender files alone do not guarantee a cheap CI run.

- Status marks evidence stale when a recorded automatic-discovery dependency (including a negative candidate, barrel or resolver config) changes or becomes unavailable. Previously unchanged defender lists could hide this drift. Native test-universe policy freshness remains pending.

- Annotation scanning and placement ID admission avoid excessive regex backtracking on long alphanumeric tokens without a hyphen; status advice uses bounded, failure-aware scanning so unrelated source failures cannot prevent its verification decision.

- Claim statement, severity, source and producer edits now invalidate cached probe evidence and appear as stale in status. Old kills cannot silently carry an edited requirement or provenance declaration.

### Changed

- Reduce repeated self-probe setup with focused defenders for 40 existing fault checks, retaining the complete native integration regressions, all 327 fault recipes, three-run confirmation and existing cost budgets.
- Bound built-in runner concurrency to one worker by default, with `--workers` overrides, and cap outer regression workers at two (one on a two-core machine).
- Drain noisy runner stdout, bound diagnostics and report reads, and terminate owned runners before restoring mutations and scratch worktrees on cancellation.
- Run the project-pinned Playwright CLI directly instead of spawning npm for each confirmation, and reset Python interpreter caches at measurement boundaries.
- Record actual probe elapsed time and unique fresh runner invocations separately from historical attributed costs; preserve all confirmation and cost gates, and invalidate reuse when native worker policy changes.

## [0.16.0] - 2026-09-30

Automated weekly release — everything merged since `v0.15.1`.

### Changed

- feat: fault-specific defenders, provenance and cost reporting (#184)
- Add advisory AI update guidance and stabilize cleanup regression (#183)
- chore(homebrew): sha256 for v0.15.1 (#182)


### Added

- Fault-specific `defendedBy` overrides, with explicit empty-list discovery,
  evidence selection provenance, per-fault cost reporting and prior-kill
  narrowing warnings (#90). Selection changes invalidate reuse and status;
  admission and changed-file coverage use the actual selected defenders.

### Changed

- New AI integrations include permission-aware, once-per-session update advice
  that identifies the actual CLI and requests approval before any upgrade.
  CLI commands and session-start hooks remain offline. Existing customized
  instructions remain untouched; safe manual refresh is documented.

### Fixed

- The daemon-cleanup regression test now requires explicit startup and
  post-cleanup release signals instead of assuming a detached process starts
  and writes within fixed sleeps. Timeout and cleanup semantics are unchanged.

## [0.15.1] - 2026-09-30

Automated weekly release — everything merged since `v0.15.0`.

### Changed

- fix: runner timeout identity and reported adoption regressions (#180)
- chore(homebrew): sha256 for v0.15.0 (#177)


### Fixed

- Assertion messages quoting "timed out" no longer become runner timeouts.
  Native timeout headers and structured timeout failures remain non-detections
  (#179).
- Configuration dependency hashing no longer rejects harmless absolute-looking
  strings such as Vite URL bases, middleware routes, or `split('/')`. Existing
  outside-project file dependencies and symlinks still fail closed (#178).
- Discovery failures no longer assert that dependencies are missing when the
  runner resolved successfully but its configuration could not be discovered.
- Each subcommand's `--help` now shows its own options and an example; global
  `--help` exits successfully and points to command-specific help (#120).
- Parent gates, status change reports, and claimed-surface counts respect valid
  nested TestGuard project boundaries. Delegated files are explicitly reported
  and require a separate child gate; invalid or symlinked markers fail (#150).

### Added

- Explicit `probe --allow-empty` adoption mode, also available as an opt-in
  GitHub Action input. A valid empty claims file skips verification without
  writing evidence; JSON keeps the `no-claims` state. Default empty probes,
  invalid claims, and explicit claim selections still fail (#176).

## [0.15.0] - 2026-09-29

Automated weekly release — everything merged since `v0.14.2`.

### Changed

- feat: harden discovery, replay, and command budgets (#174)
- chore(homebrew): sha256 for v0.14.2 (#173)


### Added

- Runner-native test discovery for Vitest, Jest, and Playwright, with bounded
  output, path validation, immutable universe manifests, exact mixed-runner
  routing, and configuration-closure hashes (including workspace configs,
  package helpers, setup files, and Python collection hooks) that prevent stale
  evidence reuse.
- Symbol-aware JavaScript/TypeScript defender discovery through named,
  default, namespace, CommonJS, and barrel re-exports. Ambiguity and bounded
  resolver exhaustion fail closed as `defender-discovery-indeterminate`.
- `probe`, `sweep`, and `replay` accept `--command-budget <ms>` as a
  cooperative measurement deadline distinct from the existing per-run
  `--budget`. It caps asynchronous children and is checked at stage and write
  boundaries; synchronous setup may overrun but cannot publish a partial
  result, so an unattempted suffix can never be reported as clean.

### Fixed

- Runner timeouts now hard-kill the original process group and descendants
  still attributable at timeout. Diagnostics explicitly say cleanup is
  unverified because a previously reparented daemon requires external OS or
  container containment.
- Generated CommonJS export mutations and unresolved symbol/configuration
  paths fail closed instead of allowing a false `nocover` result.
- Dirty-tree preflight now resolves the same full primary-plus-owned runner
  universe as measurement, including custom Playwright names and imported
  configuration helpers; discovery failure blocks rather than hiding edits.

## [0.14.2] - 2026-09-28

Automated weekly release — everything merged since `v0.14.1`.

### Changed

- chore(homebrew): sha256 for v0.14.1 (#171)

## [0.14.1] - 2026-09-27

Automated weekly release — everything merged since `v0.14.0`.

### Changed

- fix: four defects that made `nocover` report discovery failures as findings (#169)
- chore: untrack local agent tooling and a generated fixture artifact (#168)
- chore(homebrew): sha256 for v0.14.0 (#167)
- docs(brief): page 6 carries what 0.14.0 changed there (#166)


### Fixed

- **`sweep` no longer refuses to write after a sweep that learned nothing.**
  `learnedProductivity` named every evidence document it *read* as an ordering
  source, while `observed` counts only `killed` and `survived` records. A
  document whose records are all `nocover` — the ordinary shape of a first
  sweep — therefore produced `sources: [...]` with `observed: 0`, which the
  sweep validator correctly refuses. Because that document is written to
  `.testguard/sweep-evidence.json`, **every later sweep failed the same way,
  permanently**, until someone deleted a gitignored file nothing mentioned. An
  ordering now names only the documents that contributed an observation, which
  is what "the documents it was learned from" always meant. Measured on an
  external corpus: this fired on 10 of 34 sweep invocations.
- **`replay` resolves Python importers with the Python resolver.**
  `replay` matched test files against a reverted source file with the
  JavaScript importer for every language. `from pkg.mod import x` carries no
  quoted specifier, so nothing ever matched, the defender set was always empty
  for Python, and **every Python verdict was `nocover`** — "no test imports the
  reverted source" — however complete the suite. `discoverDefendersDetailed`
  has always branched on the target's language; `replay` now does the same.
- **A runner that matches no test file is no longer selected silently.**
  `--runner auto` tries vitest, jest, then python. A TypeScript project on
  Playwright resolves neither JavaScript runner, so `auto` reached python
  wherever a `python3` existed, globbed for `.py`, found none, and reported
  every fault as `nocover`. `auto` now prefers a resolvable runner that can see
  test files, and when none can it says so (`no runner matched a test file …
  every verdict will be nocover`) instead of letting discovery's failure read
  as a finding about the project. An explicitly named `--runner` is still
  honoured; every selection now reports `testFiles`.

- **`replay` no longer reports `nocover` when it removed the only test file.**
  Removing the fix's own test removes the whole FILE, and on a project with
  few, large test files that also removes tests which pre-dated the fix and
  might have caught the bug. Nothing is left to run, so nothing can be
  concluded: the verdict is now `unverifiable` with reason
  `the-fix-shipped-the-only-test-file`. `nocover` is a statement about the
  PROJECT — "no test exercises this" — and it enters the calibration as a
  miss, so the old behaviour charged a project for evidence the measurement
  itself destroyed. The validator now refuses the mislabelled form, and
  `GATE-SEMANTICS.md` carries it as a third rule beside de-duplication and
  test removal.

### Changed

- **Python: a module-level dunder assignment is no longer proposed as a
  fault.** `__version__`, `__all__` and `__author__` at module level are
  metadata nobody writes a test for, so a survivor on one teaches the
  survival-learned ordering to prefer a barren class — the same reasoning that
  already sets a presentational JSX element aside. Narrow on purpose: a
  module-level *constant* such as `DEFAULT_MAX_SIZE = 100` is still proposed,
  because removing a real default changes a real default.

### Changed

- The brief's page 6 says what 0.14.0 changed there: the evidence now names
  the mocked layer and the assertion shape beside a save-path survivor's
  verdict, and the fourth rule of the lower rungs — whatever a sweep does not
  probe, it counts, presentational elements included. Re-rendered; still eight
  sheets from eight pages.

## [0.14.0] - 2026-09-22

Automated weekly release — everything merged since `v0.13.0`.

### Changed

- fix: three defects the arid measurement found, presentational JSX set aside, and the claimspec signal bump (#164)
- docs: carry the 0.12 and 0.13 results into the brief and the prior-art record (#162)
- chore(homebrew): sha256 for v0.13.0 (#161)


### Added

- **claimspec v1 evidence admits `persistence-payload-unasserted`** to
  `defenders.signals`, the enum shared with every claimspec consumer. The
  signal had lived only in the sweep document, so `probe` could not surface
  why a save-path survivor was missed. Now a `survived` record whose fault
  sits on the write path carries it for each resolved defender that mocks the
  persistence layer, with the mocked `specifiers` and the file's assertion
  `counts` (exact, partial, argument-free). The validator refuses it on any
  other verdict, on a file that is not a resolved defender, or without its
  reason — the same rule the sweep document already enforced on its
  findings, and the sweep now repeats what the record says rather than
  re-deriving it. Conformance carries a valid example and three invalid
  cases. No consumer outside this repository validates claimspec evidence
  today; DocGuard's adoption (docguard#420) is notified rather than broken.
- `sweep` sets aside a purely presentational JSX element — an icon, or a
  static wrapper with no expression and no handler — instead of spending a
  probe run on it, and says so: `selection.presentational` in the document, a
  line in the report, and the remainder arithmetic now proves
  proposed = probed + deferred + set aside. Measured on a 14-file UI diff:
  150 of 510 proposals, 29 of 30 probe slots and 7 of 10 survivors were of
  this shape — Google's definition of an arid node, in a syntax Google never
  mutated. Because the ordering learns from survival, those survivors were
  also teaching it to rank the class higher; set-aside proposals never enter
  the evidence, so they no longer can. Google's own five arid categories were
  measured at under 1% of proposals and are not suppressed.

### Fixed

- Python defender discovery lost the last name on an import line that ends in
  a comment: `from pkg import cli, demo  # noqa: E402` found only `cli`, and
  `import pkg.demo  # noqa` found nothing. On a real suite where `# noqa` is
  the idiom of every src-layout test, 12 of 30 probed faults were reported
  NOCOVER for modules whose tests import them — a gating verdict in the
  forbidden direction. Comments are now stripped before names are read.
- File walking descended into `.claude/`, so a nested agent worktree under
  `.claude/worktrees/` contributed another branch's tests as defenders of this
  tree — files the scratch worktree cannot even contain, because the directory
  is gitignored. `.claude` joins the tool-directory skip list, and the claim
  that promised this now names it.
- The Python `statement-deleted` producer proposed on lines inside a bracket
  opened earlier — `help="…")` inside an `add_argument(` — and none of those
  faults compiled: 81 of 600 proposals on a real CLI (13.5%). The producer now
  tracks bracket depth across lines (triple-quoted strings included, so a
  docstring's parentheses cannot leave the rest of the file "inside") and
  refuses the `pass` shapes there; dict entries and call arguments keep their
  own producers. Re-measured: 7 of 526 (1.3%).

### Changed

- The self-probe cost budget is 1650 s, from 1440. Six new claims (85 s on
  the Node 22 PR leg, worst 22 s, all under the 100 s per-claim ceiling) took
  that leg from 1367 s to 1457 s, over by 17 s. The v0.13.0 release job
  measured 1113 s from scratch, but the PR leg runs the same claims 25-30%
  slower and is where the ceiling is checked, so 1650 restores ~13% headroom
  over the leg that binds. The per-claim ceiling is unchanged.
- The technical brief carries the 0.12 and 0.13 results it was missing: the
  whole-surface provability measurement (32 of 37 files that write are defended
  only by tests that mock the database) replaces the sample-level number in
  Fig. 7; the ladder's second rung is now a shipped verb with a real finding
  (a five-line concern found an admin route whose owner/manager check can be
  forced to `false` with no test failing) rather than a description of intent;
  and the first rung says its ordering learns from the project's own runs.
  Re-rendered; still eight sheets from eight pages.
- `docs-canonical/PRIOR-ART.md` records the arid-node measurement instead of
  a promise: every proposal from four sweeps over two of the maintainer's
  repositories was classified by hand against Google's five arid categories,
  and they account for under 1% of what the producers propose. No suppressor
  is built for them. The same pass found what IS material — presentational
  JSX taking 29 of 30 probe slots on a UI diff, and 13.5% of Python proposals
  that cannot compile — and lists both as open, with numbers.
- `docs-canonical/PRIOR-ART.md` no longer lists the feedback loop and concerns
  as unbuilt. The two gaps that remain are restated precisely: the loop learns
  from verdicts rather than explicit developer clicks, and concerns have no
  model-backed producer.

## [0.13.0] - 2026-09-22

Automated weekly release — everything merged since `v0.12.0`.

### Changed

- chore(homebrew): sha256 for v0.12.0 (#159)
- feat: persistence provability, and an ordering that learns from this project's own verdicts (#157)


## [0.12.0] - 2026-09-22

Automated weekly release — everything merged since `v0.11.0`.

### Changed

- feat(sweep): --save-paths, and the denominator a save report is read against (#156)
- docs: make the brief describe what the tool actually does, and record the prior art (#155)
- chore(homebrew): sha256 for v0.11.0 (#153)


### Added

- **Concerns** — one sentence a human writes that generates faults across a
  whole surface, the rung between writing nothing and writing a claim per
  behaviour. A concern says *where* to look and *which shapes of break* are
  relevant: `"every write persists the data it was given"` targets the write
  sites and applies the payload producers. `testguard concerns` lists them,
  `sweep --concern <ID>` aims a sweep by one, and `--save-paths` is now sugar
  for the built-in `SAVE-PERSISTS`.
  - Two built-ins ship, and only two: an authorization concern would need a
    heuristic for "which files check permissions", and a guess there is the
    non-actionable noise that gets a check switched off. A project that knows
    its own auth layer says so with a `glob` target in three lines.
  - A project concern with the same id **replaces** a built-in, so a team can
    retune `SAVE-PERSISTS` for an ORM this tool does not recognise without
    forking anything. The replacement is reported, never silent.
  - `urn:claimspec:v1:concerns`, with rules that refuse a glob target naming no
    globs (it would match nothing and report clean) and an empty fault-class
    list (a typo for "every class", every time).
  - **No model is required, deliberately.** A concern's useful core is a named
    scope plus a producer selection, which the mechanical producers already
    satisfy — so every verifying command stays offline and NFR-01 is unchanged.
    An LLM can later propose faults a line-oriented producer cannot see, as an
    additional source for a concern that already works.

### Added

- A save-path sweep now reports **what its defenders could prove**, before it
  reports what they did: per file, whether every defender mocks the persistence
  layer (call shape only), at least one does not (a real write is possible), or
  there is no defender at all. When nothing is unmocked the report says so
  outright — a clean probe there is not evidence of persistence, it is evidence
  that nothing could have measured it. Measured on a real AI-authored
  application: of 37 files that write to storage, 32 were defended only by
  mocking tests.
- `scope.provability` on the sweep document, with a validator rule that every
  target is classified exactly once.
- The candidate ordering now **learns from this project's own probed verdicts**
  instead of only the shipped productivity prior. Every evidence record already
  carries a `faultClass` and a `verdict`, so "how often does a fault of this
  class survive *here*" is a tally rather than a new thing to capture. A sweep
  persists its own evidence to `.testguard/sweep-evidence.json` — beside the
  canonical one, never replacing it — so the next run learns from
  machine-proposed faults, the same distribution the ranker orders. The sweep
  document records `ordering.observed` and `ordering.sources`, because an
  ordering nobody can trace is a number nobody should trust.

### Added

- `sweep --save-paths` — sweep every file that writes to storage instead of the
  diff, and report the surface as the denominator the findings are read
  against. A diff cannot answer how many save paths exist, and a clean report
  over an unstated denominator is a sample of unknown size. The sweep document
  gains `scope.mode`, `scope.writeSites` and `scope.payloadFields`, and the
  validator refuses a save-paths sweep that omits its surface.
- `src/supply/savepath.mjs` — the write-site enumerator: which calls put data
  into storage, and which payload keys sit on their own line (the ones a
  `field-dropped` fault can anchor to). Measured on a real AI-authored
  application: 119 writes across 37 files carrying 226 payload fields.

### Fixed

- `walk()` skipped `dist` and `coverage` but not `.next`, `build`, `out`,
  `.svelte-kit`, `.turbo` and their siblings, while the claim above it already
  promised that a build's test files cannot be picked up. A scan of a real
  Next.js application counted 104 files instead of 32, because `.next/` carries
  compiled copies of the application — its writes and its tests. The claim was
  right; the list was short.

### Added

- `docs-canonical/PRIOR-ART.md` — the canonical record of what was taken from
  Google's and Meta's mutation-testing programmes, what was deliberately not
  taken, the measured reason no model decides a verdict, and the known gaps in
  what was borrowed. Registered with DocGuard.
- README prior-art section pointing at it.

### Changed

- The technical brief now describes what the tool actually does. A new
  *Starting from zero* page carries Field report C (the persistence-path
  measurement: 12 of 26 faults survived a green suite, all of them a dropped
  payload field) and the claim-supply ladder; prior art names Google and Meta
  and what each solved; the decision-model result is stated as a measurement
  rather than a design assertion; and a *what it deliberately is not* section
  closes it. `sweep` added to the verb table. Six pages to eight, re-rendered.

## [0.11.0] - 2026-09-21

Automated weekly release — everything merged since `v0.10.4`.

### Changed

- feat(sweep): findings on a repository that has no claims yet (#151)
- chore(homebrew): sha256 for v0.10.4 (#149)


### Added

- `testguard sweep [dir] --changed <ref>` — the cold start. Proposes faults for
  the changed source files that carry no claim, probes a bounded selection, and
  reports what a green suite did not notice. Never writes
  `testguard.claims.json`; its evidence never replaces
  `.testguard/evidence.json`; only `survived` and `nocover` exit 1, so a
  proposal the tool could not anchor or compile is reported and never gates.
  Offline, like every other verifying command.
- Selection follows Google's mutation service: at most 7 × |files| candidates,
  spread round-robin across files, ordered on the measured productivity of the
  fault class and shrunk toward a neutral prior so one observation never
  dominates (`src/supply/select.mjs`).
- `persistence-payload-unasserted` — why a survivor on a write path was missed:
  the defender mocks the persistence layer and the file's call assertions never
  name an exact payload, so a field dropped from a write cannot fail them.
  Descriptive, never predictive; attached only to a survivor on a write path
  (`src/supply/persistence.mjs`).
- `urn:claimspec:v1:sweep` — the sweep document, with semantic rules that check
  a cap never hides its own remainder.
- Five self-claims (8 faults) covering the cap arithmetic, the exit-code rule,
  where the persistence signal may be attached, per-file cap fairness, and that
  one assertion's arguments are read without reading the next one's.

## [0.10.4] - 2026-09-21

Automated weekly release — everything merged since `v0.10.3`.

### Changed

- chore(homebrew): sha256 for v0.10.3 (#147)


## [0.10.3] - 2026-09-20

Automated weekly release — everything merged since `v0.10.2`.

### Changed

- fix(gate): infer safe local change base (#145)
- chore(homebrew): sha256 for v0.10.2 (#144)


### Fixed

- Bare `testguard gate` now discovers an ordinary clone's remote default
  branch and reports how it chose the comparison. It still fails closed on
  ambiguous Git state: the default branch is not compared to itself, and a
  feature branch's same-name tracking ref is never accepted as its base.

## [0.10.2] - 2026-09-20

Automated weekly release — everything merged since `v0.10.1`.

### Changed

- fix(release): publish the live Homebrew tap (#142)
- chore(homebrew): sha256 for v0.10.1 (#141)


### Fixed

- Releases now publish the registry-verified Homebrew formula to the live
  `raccioly/tap` repository with a dedicated, tap-scoped deploy key. The
  release fails closed if that copy cannot be made, instead of updating only
  the staging formula in this repository while users remain on an old version.

### Changed

- The self-probe cost budget is 1440 s, from 1230. The cold v0.10.1 release
  measured 1210 s before the four-fault live-tap claim added about 53 s; 1440
  restores the established ~14% CI headroom. The 100 s per-claim ceiling is
  unchanged, so an individually expensive claim still fails the gate.

## [0.10.1] - 2026-09-19

Automated weekly release — everything merged since `v0.10.0`.

### Changed

- fix(probe): preserve repeated claim selections (#139)
- chore(homebrew): sha256 for v0.10.0 (#138)


### Fixed

- Repeated `probe --claim` flags no longer collapse silently to the last value.
  Repeated and comma-separated ids are flattened in first-seen order,
  duplicates are collapsed, empty selections fail, and both human and JSON
  partial-run output show requested versus probed ids and counts. Probe JSON is
  now validated against the published status schema before it is emitted. The
  singular `scaffold` and `admit` forms reject ambiguous repeated values.

## [0.10.0] - 2026-09-19

Automated weekly release — everything merged since `v0.9.4`.

### Changed

- feat(status): expose claimed source surface (#135)
- chore(homebrew): sha256 for v0.9.4 (#136)


### Added

- `status` now makes the claim denominator visible: claimed versus current
  source modules, coverage of the 20 highest-churn modules over a bounded
  200-commit window, and specific unclaimed modules ranked by churn with
  explicit path-risk signals. A clean project whose majority of modules are
  still unclaimed is directed to scaffold the highest-churn gap. The existing
  co-authorship caveat is also printed by both `status` and `probe`, rather
  than remaining available only in JSON and the agent brief.

## [0.9.4] - 2026-09-19

Automated weekly release — everything merged since `v0.9.3`.

### Changed

- fix(test): ignore nested agent worktrees (#133)
- chore(homebrew): sha256 for v0.9.3 (#131)


### Fixed

- The canonical `npm test` command no longer collects suites from live nested
  worktrees under `.claude/`. A parked checkout can remain safely available
  without its unfinished tests or fixtures contaminating the main tree's gate.

## [0.9.3] - 2026-09-19

Automated weekly release — everything merged since `v0.9.2`.

### Changed

- fix(release): clear held Homebrew PR runs (#129)
- chore(homebrew): sha256 for v0.9.2 (#128)


### Fixed

- Bot-created Homebrew checksum PRs now clear GitHub's first-time-contributor
  workflow holds themselves, using the same fail-closed helper as scheduled
  release PRs. A release no longer finishes publishing while leaving its final
  formula update waiting for a manual Approve click.

## [0.9.2] - 2026-09-19

Automated weekly release — everything merged since `v0.9.1`.

### Changed

- feat(claims): preflight fault anchors (#126)
- chore(homebrew): sha256 for v0.9.1 (#125)


### Added

- `claims --check-anchors` locates every exact fault anchor and syntax-checks
  supported in-memory JavaScript and Python replacements without starting a
  runner or touching the tree. CI runs the sub-second preflight before the
  self-probe, while `status` reports rotted anchors as `invalid-anchors` with
  the precise fault to repair. Repairs remain a reviewed judgement call:
  there is deliberately no fuzzy match or `--fix`.

## [0.9.1] - 2026-09-19

Automated weekly release — everything merged since `v0.9.0`.

### Changed

- docs: the brief catches up with the tool, and stops falling behind (#112)
- chore(homebrew): sha256 for v0.9.0 (#110)
- feat(cost): two ceilings, the report where it is read, and three claims off expensive defenders (#113)
- fix(release): approve the runs GITHUB_TOKEN's own PR leaves held (#111)


### Added
- **A second cost ceiling, on the claim.** The total alone cannot see the
  failure it was meant to catch: a new calibration claim cost 51 s for two
  faults purely by being written into `replay.test.mjs` rather than
  `calibration.test.mjs`, and re-pointing it took it to 4.9 s while the total
  never moved. A per-fault average is worse — the regression that prompted
  this budget raised the fault count 59 to 91 while per-fault cost barely
  moved, so an average would have reported everything fine.

  `perClaimSeconds` is 100 s, just above today's worst claim
  (`TG-ADMIT-NEEDS-ALL-KILLED`, **87 s in CI** for one fault), so the rule
  reads: no new claim may be worse than the worst we already have. Calibrated
  against CI and not the local figure — 75 s, set from that claim's local
  66.5 s, tripped on the first CI run. This file already warns about exactly
  that for the total (950 s was 18% over local but 4.6% over CI, and the first
  PR adding a claim tripped it); the same error applies one level down. A breach names the claim
  and its remedy — a cheaper defender, not a bigger budget. The field is
  optional and additive: a budget without one behaves exactly as before.
- **The cost report goes to the CI job summary, not only the log.** The gate
  went from 9.6 to 23.6 minutes across one merged pull request and nothing
  said a word, because `--cost` only ever printed into a log nobody opens
  while it is passing. The summary is read without opening anything, so the
  number is in front of a reviewer while the change is still a change.

### Performance
- **Three claims moved off expensive shared defenders: 65 s, ~30 s and ~30 s
  down to under 2 s each.** All three faulted a *pure* function while naming
  an integration test file, and a claim pays for every test in the file it
  names. `TG-SURVIVOR-PROVES-THE-SUBJECT-RUNS` faults `classify()` but was
  defended by `negative-control.test.mjs`, which spawns real runners against
  fixture repositories; `TG-LABEL-NEVER-GUESSES` faults `labelDiff()` and
  `TG-REPLAY-FLAKY-IS-NEVER-CAUGHT` faults `classifyReplay()`, both defended
  by `replay.test.mjs`, which builds a scripted git corpus.

  Two were a straight move of an already-isolated `describe` block into
  `test/label.test.mjs` and `test/replay-verdict.test.mjs`; only the `classify`
  case needed a test written. Each was proved with `admit` — passes on HEAD and
  fails on every fault, 3/3 — *before* the expensive defender was dropped, and
  never the other way round. The integration files keep their remaining claims,
  where the fixture is the point.

### Changed
- **The cost budget is 1230 s, from 1350.** 1350 was set defensively against a
  reuse-affected 1123 s, because this budget is defined against a from-scratch
  probe and none had run yet. `release.yml` then measured **1081 s** at 129
  faults on the v0.9.0 release commit with no reuse — so the six field-report
  claims cost +82 s, not the +120 s a per-fault average predicted. 1230 is
  ~14% over 1081, the same headroom rule that set 1100 against 962. Leaving it
  at 1350 would have let a 25% regression pass unnoticed.

### Fixed
- **The release no longer waits for a human to click Approve.** v0.9.0 sat with
  every required check green and merged nothing. The `pull_request` runs a
  release PR creates are held at `action_required`, because the repository
  requires approval from first-time contributors and `github-actions[bot]` is
  permanently one — it never authors a merged commit, so it can never
  graduate. Held runs leave check suites QUEUED on the head sha, the status
  rollup never reaches a terminal state, and auto-merge waits on it even though
  `test (20/22/24)` are already green from the dispatched run.

  `scheduled-release.yml` now approves those runs itself. `GITHUB_TOKEN` is
  permitted to do this — `actions: write` carries the approve permission,
  measured 201 against a bot PR's own held run — and the workflow already held
  that permission, so nothing was granted and no secret was added. It may still
  not approve a *review*, which is a different gate and remains ours alone.
  A run left held after the poll is an `::error::` naming the run, never a
  silent wait.

  This is the third `GITHUB_TOKEN` wall in the same chain, after "raises no
  `pull_request` event" (#105) and "its push raises no `push` event" (the
  hourly sweep in release.yml). All three have the same root: an action taken
  by `GITHUB_TOKEN` does not trigger the event that would normally follow it.

### Documentation
- **The technical brief describes the tool that exists.** It was last rendered
  when it covered one verb, `probe`, and said nothing about `replay` and its
  calibration — the empirical answer to whether an injected fault resembles a
  real bug, which is the question a document arguing "evidence, not output"
  can least afford to omit. A new page covers the eleven verbs and the
  calibration, carrying the README's own framing: the greenfield transfer is
  unproven, and `replay` is the instrument rather than the answer. The verdict
  table, the cost formula and the prior-art section were checked against the
  code and left alone.
- **The brief's PDF is rendered by the release instead of by memory.** Its
  masthead read `v0.6` through three releases because nothing ever ran
  `build-one-pager.mjs`. The HTML masthead is now a version surface and
  `scheduled-release.yml` re-renders the PDF in the same step as the sync —
  the same step, because an HTML and a PDF that disagree are worse than a
  document uniformly out of date. `--require-chrome` makes a missing browser
  fail the release rather than silently commit a stale PDF, and every render
  must produce exactly one sheet per `.page` div: a section a few pixels too
  tall spills onto a second sheet with no warning from Chrome, contradicting
  the "Page N of M" footers the document prints about itself.

## [0.9.0] - 2026-09-18

Automated weekly release — everything merged since `v0.8.1`.

### Changed

- fix: the five findings from the 0.8.1 pocket-archive field report (#107)
- chore(deps): jest 30.5.1 -> 30.5.2 (#106)
- feat(release): the release PR starts its own CI (#105)
- fix(release): tag through the API when the push is refused (#104)
- chore(homebrew): sha256 for v0.8.1, from the published tarball (#103)
- fix(release): a blocked pull request says which setting blocks it (#102)


### Fixed
- **`scaffold` no longer dies on a zero-valued window literal, and proposes a
  real fault for one.** The window producer weakened a literal by ×1000, and
  ×1000 of `0` is `0` — the replacement equalled its find, which the schema
  rejects outright, so a single `expired: 0` aborted the whole file and printed
  a raw Node stack. A 725-line source was unscaffoldable for this reason. The
  same defect sat in the work-factor producer, where `rounds = 1` collapsed to
  `1`, and in both Python producers, where `timeout=0` is PEP 8 spacing and so
  the common form. The two cases are not the same, and are not fixed the same
  way: a zero window is exactly the window worth widening, so it now widens to
  a real value; a work factor already at 1 has nothing weaker to become, so it
  proposes nothing rather than proposing itself. `usableProposal()` refuses a
  no-op whatever a producer hands it, which makes the rule structural instead
  of remembered.
- **`if (…) continue;` and `if (…) break;` are guards.** Only `return` and
  `throw` were read as guard bodies, so pure selection-over-rows — the shape
  the "pure logic, caller does the IO" advice produces — got no proposals at
  all. Two fully-claimed files of seven such guards each returned nothing,
  while the hand-written faults on those same lines all killed: the shape
  `scaffold` skipped was the one demonstrably worth proposing. Both the
  single-line and the block form, in JavaScript and Python.
- **An unexpected exception is named as our bug and keeps its trace.** Four
  error classes became `error: …`; everything else reached the user as a Node
  stack trace ending in `Node.js v24.18.0`, which reads as "your repository
  broke the tool" and gives the operator nothing to do. It now says whose
  defect it is and where to report it, and still prints the trace — a framed
  error without one cannot be reported.
- **Every surface that describes the session-start hook is held to the code,
  not just the README.** 0.6.0 banned "falls back to npx" in README.md and
  added a mechanical check there. The same sentence lived in the line `init`
  prints as it installs the hook and in the `--help` entry, and both went on
  promising an `npx --no-install` fallback that `hookCommand()` had stopped
  emitting — the sentence the user reads at the moment the hook is installed
  described the network-reaching mechanism that was removed for reaching the
  network. `TG-README-HOOK-MATCHES-THE-CODE` is now a claim about the
  property, over all four surfaces. The fourth, `docs-canonical/SECURITY.md`,
  was found by DocGuard while this claim was being widened from one to
  three; it is correct today, and is checked because that is where the
  sentence lives, not because a defect had been found there.
- **A test runner that has already exited is not reported as contention.**
  `ps` is a snapshot, and a suite that finished between the snapshot and the
  warning produced "1 test runner is already running (pid 65751)" for a process
  the operator could not find. Liveness is re-checked immediately before
  reporting. Detection stays best-effort: `EPERM` means running, not gone.
- **A release can tag itself even when `main` moves underneath it.** A GitHub
  App may not *push* a ref whose `.github/workflows` differ from the current
  default branch, so v0.8.1's tag was refused seven minutes after an unrelated
  workflow PR merged — a release that was otherwise complete. `create-release`
  still pushes first, and now falls back to creating the tag through the API,
  which adds a ref to a commit already in the repository and so is not subject
  to that restriction. Any other push failure is still fatal and says so.
- **A release that cannot open its pull request says why.** `GITHUB_TOKEN`
  cannot call `createPullRequest` unless "Allow GitHub Actions to create and
  approve pull requests" is enabled, and v0.8.1 hit exactly that: the branch,
  the bump and the diff were all correct and the run still ended in a bare
  `GraphQL: GitHub Actions is not permitted to create or approve pull
  requests`. Both `scheduled-release.yml` and `release.yml`'s `homebrew-sha`
  job now name the setting, give the one-line `gh api` equivalent and the
  manual `gh pr create` fallback, and say what stays stale until it is fixed.
  The failure is still a failure: the branch exists without a PR, and for the
  formula `detect-version` keeps reporting the hash owed on every sweep.

### Changed
- **The calibration counts escaped bugs, not every commit that changed source
  and a test together.** `p` is P(the suite misses it | a *bug* of this class
  escapes), but the corpus was every commit with a source-and-test pair — which
  in a conventional-commits repository is every feature, since a feature ships
  with its tests as a matter of course. One run reported "12 of 12 measurable
  bugs invisible — 100%" over five `feat:`, a `refactor:`, a `style:` and a
  commit whose entire purpose was adding a test; only four were `fix:`. The
  finding survived the correction — all four real fixes came back `blind` — and
  is stronger stated over the four honestly than over the twelve loosely.

  Selection is unchanged: the source-and-test pairing is still all that can be
  judged without reading a subject line, and replaying a feature still measures
  something. What narrows is the estimator. Where a majority of replayed
  subjects carry a conventional type, `p` is computed over the `fix:`/`revert:`
  records; `replay` prints both rates and the type breakdown so the narrowing
  can be checked; and `calibration.json` records which rule produced it in
  `source.detail`, so two calibrations from two populations can never be
  compared by accident. A conventional repository with no `fix:` in range
  calibrates nothing and says to widen the range, rather than silently counting
  features as bugs.
- **`baseline` stops printing advice that rots, and stops repeating it.** It
  named `.testguard/evidence.json` and `.testguard/brief.json` long after the
  tool had grown to ten regenerated outputs, and printed them every run whether
  or not the project already ignored them. The list now lives in one place,
  owned by `init`, and only the outputs a project does not yet ignore are
  printed — asked of git, so `.testguard/*` with negated exceptions, a global
  ignore file and `.git/info/exclude` all answer correctly. `replay.json`,
  `calibration.json`, `ci-self-evidence.json` and `.testguard/ci/` were missing
  from the list `init` writes and have been added.
- **The weekly release starts its own CI, so no human step is left.** A pull
  request opened by `GITHUB_TOKEN` raises no `pull_request` event, so the three
  required Node legs never started and auto-merge sat on checks that would
  never run — the workflow simply printed `gh workflow run ci.yml --ref
  release/vX.Y.Z` and waited for someone to read it. It now dispatches that
  run itself, as `release.yml`'s `homebrew-sha` job already did, guarded so a
  re-run does not queue a second identical run. With
  "Allow GitHub Actions to create and approve pull requests" enabled, a
  release now needs no manual step at all.
- **The cost budget records a from-scratch release measurement.** 999 s for
  115 faults on the v0.8.1 release commit, corroborated at 988 s on the
  commit before it, against the unchanged 1100 s ceiling. The previous record
  was 962 s at 96 faults.

### Performance
- **The self-probe cost budget is 1350 s, from 1100.** Six new claims and 14
  new faults took the gate from 115 to 129 faults and 690 to 774 runs, and CI
  measured 1123 s against the 1100 ceiling. The budget exists to make exactly
  this visible rather than let it pass, so the raise is recorded with its
  measurement and its reason in `testguard.cost-budget.json`. Two caveats are
  written down there: the 1123 s run restored a cache under the fallback key
  and so reused some verdicts, which makes it a floor rather than the
  from-scratch figure this budget is defined against; and the number is
  expected to come back down, because 44% of the gate is two shared defender
  files re-run once per claim that names them. A third is recorded too: the
  reported total is modelled rather than wall clock, because a reused record
  contributes what it cost when it was last probed, so the same commit
  measured 1123 s and then 1025 s depending on what the cache restored.
- **The new calibration claim costs 4.9 s instead of 51 s.** Its tests are
  pure — no git, no fixture corpus, no scratch worktree — but they were added
  to `replay.test.mjs`, whose scripted-corpus setup costs tens of seconds a
  run, and a claim pays for every test in the file it names. Moved to
  `calibration.test.mjs`, which exists for exactly this, and the claim
  re-pointed. Same two faults, still killed 2/2.

### Documentation
- The README shows an ignore-file entry. It was mentioned twice without one,
  so the field name (`pattern`, not `value`) and the fact that `expires` is a
  full timestamp rather than a date had to be discovered from a validator
  refusal.
- `--help` shows `gate --changed HEAD --include-dirty`. `--include-dirty` needs
  a reference, and that combination is the one form a pre-commit hook wants.

## [0.8.1] - 2026-09-18

Automated weekly release — everything merged since `v0.8.0`.

### Changed

- fix(release): the release allow-list is derived, not retyped (#100)
- fix(release): the weekly release verifies the tree it is about to ship (#99)
- ci(release): set the Homebrew sha256 from the published tarball (#98)
- chore(homebrew): sha256 for v0.8.0, from the published tarball (#97)


### Fixed
- **A release is no longer blocked by an allow-list that forgot one of its own
  surfaces.** `sync-release-version.mjs` rewrites
  `packaging/gitlab/testguard.gitlab-ci.yml`, and that path was missing from
  both release guards: `scheduled-release.yml` would have failed with
  "unexpected file in release diff" for a file the release exists to write,
  and `auto-merge.yml` would have held every release PR for human review. The
  script gained `--list-surfaces`, derived from the same table the writes use;
  `scheduled-release.yml` now builds its allow-list from that instead of a
  retyped copy. `auto-merge.yml` keeps an explicit list on purpose — it is the
  gate that merges without review — and a test now fails when that list omits
  any release surface. Claim `TG-RELEASE-SYNC-CHECK-FAILS-ON-DRIFT` gains a
  fifth fault.
- **The weekly release workflow can actually cut a release.** Its "verify the
  tree is still green" step probed in worktree mode straight after syncing the
  version surfaces, so the probe refused to run: the sync leaves
  `packaging/gitlab/testguard.gitlab-ci.yml` uncommitted and that file is the
  fault target of `TG-GITLAB-PROBE-EXIT-PRESERVED`, which worktree mode
  correctly treats as a dirty defender (exit 2). It now probes with
  `--include-dirty`, which verifies the bumped tree that is about to be
  released rather than the version before it. `scheduled-release.yml` had
  never completed a run since the GitLab template became both a sync surface
  and a fault target on 2026-09-17; every release so far was cut by hand.
- **The Homebrew formula's `sha256` matches its own `url`.** It had carried
  `385d69f9…` unchanged across v0.6.0, v0.7.0 and v0.8.0 while
  `release:sync` bumped the `url` each time — a hash that matches none of
  the 0.4.0–0.7.0 tarballs, so `brew install` from the staged formula could
  never have verified. Set to the sha256 of the published
  `testguard-cli-0.8.0.tgz` (`5305ce22…`), computed from the registry, not
  from a local `npm pack`.
- **`release.yml` sets the Homebrew `sha256` itself, after publishing to npm.**
  The formula header used to tell a human to run `curl | shasum` each release,
  and nobody did. `sync-release-version.mjs --sha256` now waits for the
  registry to serve the tarball (a publish is `PUT 202`; the file can lag by
  minutes), hashes exactly the bytes Homebrew will download, and writes the
  formula only when the value changes; a `200` that is not a gzip tarball is
  refused, never hashed. `main` is protected, so the change lands as a bot PR
  with auto-merge armed and CI dispatched by the workflow. The hash is a
  release surface like the URL beside it: `detect-version` compares the
  formula against the tarball (`--check --online`) on every hourly sweep, so
  a failed run is retried the way a failed publish is, and `--check` refuses
  the `385d69f9…` placeholder outright. Claim
  `TG-RELEASE-SYNC-CHECK-FAILS-ON-DRIFT` gains three faults for the new modes.
  Only the next release exercises the workflow path end to end.

## [0.8.0] - 2026-09-18

A calibration you can quote.

A calibration document now says what its number means and where its labels
came from, and it reproduces: `p` and every interval are recomputed by the
validator from `n`, `positives`, `method` and `confidence`, at the document's
own precision — the spec's own example had carried a truncated bound since
the day it was written, and nothing could notice. `nocover` counts as the
miss it is, so a project with no tests at all for a subsystem no longer
outscores one with weak tests. The format also carries what
websec-validator's shipped table already said — corpus, caveat, a producer
floor, backoff tiers, a labelled prior — so a second tool's honesty survives
translation; that table is now a conformance example, and "adoptable" means
the file validates rather than a sentence saying so. Underneath: the
self-probe gate is held to a cost budget (#89), and a reserved method has
somewhere to put its data (#91).

### Added
- **A calibration can now say what it measures and where it came from** (#82).
  websec-validator's shipped `calibration.json` already carried `corpus`,
  `min_n`, `caveat`, `evidence_status` and `limitation` — the fields that say
  "indicative, do not quote this number" — and claimspec had nowhere to put
  them, so adopting it would have stripped that honesty in translation. It
  also had nowhere to say what `p` *was*: testguard's is a miss rate where
  high is bad, websec's is P(real) where high is good, and both validated
  identically. The schema gains `measures` (a registry: `escape-missed`,
  `finding-real`), provenance in `source` (`corpus`, `caveat`, `limitation`,
  `evidenceStatus`, a `tool-oracle` kind, and an unconstrained `detail` on the
  `methodDetail` pattern), a producer floor `minN` that consumers may raise
  and never lower, ordered `backoff` tiers so a class→label→prior cascade is
  expressible, a `fallback` whose shape says it is a guess, a per-cell
  `breakdown` that sums to `n`, `p: null` at `n = 0`, and `|`-compound bucket
  keys whose arity the validator checks. Every field is optional and absence
  means *unattributed* — readable, not quotable — so no existing document
  breaks; testguard's emitter always writes them and a self-claim guards it.
  The proof of adoption is a file, not a sentence: websec-validator's table,
  translated field for field, is now `spec/conformance/examples/calibration-websec.json`
  and validates with every number reproducing. `GATE-SEMANTICS.md` records
  the merge rule (sum counts, recompute, never average; only when `measures`
  and `bucketBy` agree) that websec's shipped-plus-local overlay already
  depends on.
- **The gate is now gated on its own cost** (#89). `--cost` has printed the
  self-probe's wall clock into every CI log since #67, and the gate still went
  from 9.6 to 23.6 minutes across one merged change without anything saying a
  word. A measurement nothing gates on is not a check — which is the premise
  this tool rests on, applied to itself.
  `testguard.cost-budget.json` carries the ceiling, its measurement and why it
  is set where it is. CI fails when the probe exceeds it and opens with the
  most expensive claims, so the first thing a failure shows is where to look.
  Raising it is a committed diff with a reason: growth is allowed, going
  unnoticed is not.
  The budget is on the **total**, never a per-fault average. The regression
  that prompted this took the corpus from 59 faults to 91 while per-fault cost
  barely moved — an average would have reported everything fine while the gate
  tripled, and a test says so. A budget that is missing or not a positive
  number is refused rather than treated as unlimited, so a typo cannot quietly
  disable the gate.


### Fixed
- **The cost budget is set against what CI measures.** 950 s was 18% over
  the local 804 s figure and only 4.6% over the 906 s CI already measured on
  `main`, so the first pull request to add any claim tripped it — #94 passed
  its own leg only because the cache reused verdicts, and `main` went red at
  981 s from scratch the moment it merged. Raised to 1100 s (~14% over the
  962 s CI measures with #82's re-pointed defenders), with the CI figures
  recorded beside the local one so the next person budgets against the
  number the check actually sees. The heavy claims the failure now names are
  the next #73-style cut.
- **Calibration's pure tests moved off the replay fixture** (the #73 pattern).
  Three calibration claims were defended by `test/replay.test.mjs`, which
  builds a scripted git corpus on every run; their kills come from pure
  `calibrationFrom` tests that need none of it. The cost budget fired on the
  first full run — 1022 s against 950 s, the top rows being exactly those
  claims — so the tests now live in `test/calibration.test.mjs`, the claims
  point there, and every fault was re-probed after the move, not assumed.
- **A cost-budget failure names its claims.** `checkCostBudget` read `id`
  from a report whose claims carry `claimId`, so the one line meant to say
  *which* claims to look at printed `undefined` five times — and its unit test
  fed the shape the code wished for, so it passed. Found the first time the
  budget actually fired. The test now goes through `costReport`, and
  `TG-COST-BUDGET-NAMES-THE-CLAIM` guards it.
- **A calibration counts `nocover` as a miss** (#82). `nocover` — no test
  even imports the broken file — is the worst replay outcome, and the ratio
  excluded it: a project with no tests at all for a subsystem scored *better*
  than one with weak tests, because its worst outcomes left the denominator
  before the ratio was taken. It now enters both sides, as it does in Stryker
  and PIT, and the replay summary says how many misses were blind and how many
  had no test at all. The schema description, the emitter's docstring and
  `GATE-SEMANTICS.md` had also disagreed about what `p` was — "P(finding is
  real)" in one place, the miss rate in another, and the docstring's two
  sentences conditioning on different denominators — and now say one thing:
  for testguard, the share of real escaped bugs the suite failed to catch.
- **A calibration's arithmetic is checked, not trusted.** The validator
  recomputed nothing: it checked that `p` sat inside `ci` and would pass a
  document with every number invented. It now recomputes `p` from
  `positives / n` and `ci` from `n`, `positives`, `method` and `confidence`
  with `spec/lib/wilson.mjs` — one implementation, shared with the emitter —
  at the document's own precision, accepting either the exact quantile or the
  textbook 1.96. The spec's own example had carried a truncated lower bound
  (6/30 → `0.09`; Wilson gives 0.0950 → `0.10`) since the day it was written,
  and websec-validator's shipped table reproduces exactly.
- **A reserved method can now say something.** #81 reserved `assertion` and
  `scan` without required fields, and `fault` / `detail` are both
  `additionalProperties: false` — so a probe using a reserved method could
  declare that it existed and **nothing whatsoever about it**: not which rule
  was checked, not where. That is not a reservation, it is a dead end, and
  DocGuard's writer would have hit it on its first line.
  Both now carry `methodDetail`: an object the spec deliberately does not
  constrain, on the probe and on the record. It is **forbidden under
  `fault-injection`**, whose shape is specified and must not acquire a junk
  drawer — a self-claim fails if that ever stops being enforced — and it is a
  staging area rather than a permanent home. What the first real consumer puts
  there is the evidence for what the specified shape should become.

## [0.7.0] - 2026-09-18

Python, and a fault that cannot hide.

TestGuard now probes Python projects with nothing installed into them, and it
no longer takes a green suite at its word: a fault applied to code the tests
never execute used to be reported as SURVIVED — an audit finding that reads as
devastating and is entirely false — and is now `unverifiable`, because the
defenders are made to prove they can fail because of that file before a
survival about it is allowed to stand.

Alongside: the shared spec is named `claimspec` and no longer assumes fault
injection is the only way to falsify a claim, one bad fault can no longer cost
the evidence for the whole run, and the self-probe gate was measured rather
than guessed at.

### Upgrading

**Some claims that were `survived` will become `unverifiable`, and your frozen
baseline will not suppress them.** This is the intended consequence of the
negative control, and it is worth reading before you re-freeze anything.

A fingerprint is derived from the claim, the subject, the file and **the
verdict**. A claim whose subject the defenders never execute was reported
`survived`; it is now `unverifiable` with reason `subject-not-executed`. That
is a different fingerprint, so a baseline frozen before this release does not
contain it, and it gates as new.

**The finding is real.** It says the defenders do not execute that file at all,
so every earlier verdict about it was a statement about their reach rather than
their assertions — including the `survived` your baseline was suppressing. A
`survived` you had accepted as known debt was, in these cases, not a measurement
of anything.

What to do, in order:

1. `testguard probe` and read the records carrying
   `detail.negativeControl: "not-reached"`. Each names a file no defender
   loads.
2. **Prefer fixing the defenders.** A claim whose subject is never imported is
   the cheapest blind spot you will ever find — cheaper than a survivor,
   because nothing was even tried.
3. If you are accepting it as existing debt for now, `testguard baseline`
   re-freezes today's findings so only newer ones gate. Do this **after**
   looking at them, not instead of.

`baseline --restamp` is **not** the command for this: it moves a baseline's
`head` onto a clean identical probe, and it requires the same fingerprints.

Nothing else in this release requires migration. The `claimspec` rename changes
no emitted document, the `method` field defaults to `fault-injection` so every
existing claims and evidence file stays valid, and the gate work changed which
tests defend which claims, never a verdict.

### Added

- **A five-page technical brief**, [`docs/testguard-explained.pdf`](docs/testguard-explained.pdf):
  the whole idea on page one, the field measurements on page two, then
  mechanics, architecture and prior art. Six diagrams, including a dot matrix
  of the 39 injected faults from the second field report — 21 survived a fully
  green suite, 39/39 killed after tests were written against the survivors. Built from
  `docs/testguard-explained.html` with `node .github/scripts/build-one-pager.mjs`
  (headless Chrome, so the one pinned runtime dependency stays one).

### Changed
- **A probe says which method produced it, and fault injection is no longer
  assumed** (#81). `claims` required `file`, `find` and `replace` on every
  fault; `evidence` required `confirmRuns`, `mode`, `defenders`, `inputs` and
  the baseline and probe runs on every record. All of those are what *fault
  injection* means by showing its work — and DocGuard verifies claims by
  reading code while websec-validator scans a surface, so neither could
  conform without emitting empty arrays, which is lying, and the one thing
  this format exists to make impossible.
  A probe now carries `method`, and a run says which method produced it.
  **It defaults to `fault-injection`, so every document written before the
  field existed validates unchanged** — verified against this repository's own
  88-claim file and every conformance example, none of which carries the field.
  The injection requirements did not disappear, they moved: the schema asks
  for them only under `fault-injection`, and the validator enforces them there
  in full. Relaxing the schema so a scanning tool can conform is not a licence
  for an injecting tool to stop showing its work, and a self-claim now says so.
  `assertion` and `scan` are **reserved**: their required fields are
  deliberately unspecified, to be defined by their first real consumer with
  conformance examples written from the shape that tool actually has.
  Designing them for an absent tool is exactly the mistake that made this
  change necessary — the spec was drafted against a single consumer and
  hard-coded its assumptions as requirements.
- **The self-probe gate, re-measured and cut** (#73). `--cost` at `ffaaa81`
  reported **1414 s across 546 defender runs for 91 faults** — back where #67
  started, because #77 took the corpus from 59 faults to 91. The gate did not
  decay; the workload grew, and nothing gated on that.
  The issue's original table pointed at `test/replay.test.mjs`. Measurement
  disagreed: that file is 138 s across *six* claims, about 23 s each, the
  cheapest per-claim cost in the top ten — the table had read a cumulative
  column as a per-claim one. The real cost was four claims paying an
  end-to-end fixture probe, 33 to 37 s a run, to falsify decisions that are
  pure functions.
  Each was re-pointed at a test that does not need the expensive setup, and
  **each was then re-probed rather than assumed**: 7 faults, 7 killed, 92 s
  where they had cost about 860 s.
  - `checkProvenance` is now exported and unit-tested. It was already a
    standalone function, and only a 33 s Python fixture probe could falsify it.
  - `argvFor` is pure, and its own comment says it is "exported so it is
    falsifiable without spawning anything" — while the claim still paid two
    fixture probes. `test/runner-argv.test.mjs` asserts the argv directly in
    126 ms, and covers `selectRunner`'s unknown-name guard too.
  - The isolation fault needed new work before it could move: forcing
    isolation to in-place left every fast test green, because they all probe
    in place anyway, so only the 37 s fixture noticed. Caught by injecting the
    fault by hand before trusting the re-point — the same trap that made two
    of five claims survive in #67.
- **`TG-PIPELINE-REPRODUCES-THE-ORACLE` is restated as
  `TG-PROBE-NEVER-EDITS-THE-TREE-IT-MEASURES`**, both faults carried over
  unchanged, the old id retired through the ignore file with a reason.
  The old statement promised that a probe "reproduces the known-answer
  fixture's verdicts exactly", and **no fault in it ever falsified that
  half**: one removes the restore, the other forces in-place isolation, and
  both are about tree safety. A claim that is defended and still over-promises
  is the one thing a probe cannot catch, so the statement was narrowed to what
  its faults actually prove — swapping the defender alone would have kept the
  over-promise and merely made it cheaper. The fixture oracle still runs on
  every `npm test` and in CI; it is no longer the defender of a claim whose
  cost it dominated.
- **The shared spec is named `claimspec`.** Schemas are now identified as
  `urn:claimspec:v1:<kind>` rather than `urn:guard-spec:v1:<kind>`.
  **No emitted document changes**: the identifier lives only in the schemas'
  own `$id`/`$ref`, the validator's registry and the documentation, so every
  evidence file, baseline, brief and status already written stays valid and
  keeps validating. Nothing needs migrating.
  The old name said which family of tools the formats came from. The name that
  matters is what they are *for* — claims, the evidence that tried to falsify
  them, and gating only the delta — and most of the tools that could adopt
  them (a scanner with an existing-violations problem, a mutation tester, an
  agent harness that needs `brief` and `status`) do no fault injection at all.
  `spec/README.md` now says so, and says plainly which kinds a second tool can
  adopt today and which cannot (#81).
- **The README leads with the plain explanation.** The research evidence is
  still there and still matters, but it is not the first thing a newcomer
  meets: an "In one minute" section now opens with what coverage cannot tell
  you, the `objectContaining` exhibit, killed vs SURVIVED, the seven verdicts,
  and — stated plainly — that mutation testing is from the 1970s and the novel
  part is binding every fault to a claim.
- The one-line descriptions on npm, PyPI and the GitHub Action now say what the
  tool does rather than what category it belongs to.

### Fixed
- **A vanished scratch worktree no longer costs the whole probe** (#64). A
  parallel session cleaning up its *own* leaked scratch worktrees deleted this
  run's while it was mid-fault; `restore()` then tried to write the original
  back into a directory that was gone, threw `ENOENT` out of a `finally`, and
  the probe died with no evidence file at all — every verdict already decided
  thrown away, and an exit code `GATE-SEMANTICS.md` does not define.
  In worktree mode the restore is belt-and-braces: the mutation only ever
  existed inside a scratch worktree that is discarded at the end of the run, so
  a target that has vanished is already restored in every sense that matters.
  It is now recorded as `detail.restoreSkipped: "target-missing"` — a reader
  can still see that the tree moved underneath the run — and the probe
  continues. Under `--in-place` the same condition is the user's own file gone
  and is still raised, loudly; so is any other failure to write the original
  back, in both modes, because a permission error can mean a mutated file left
  on disk.
  More generally, **one bad fault no longer costs the evidence for the other
  forty**. An unexpected throw inside a fault's probe ends *that fault* as
  `unverifiable` with reason `probe-error` and a `detail.message` naming what
  threw; the run finishes and writes its document. The verdict gates, so the
  failure is loud rather than absorbed into a green run, and a `probe-error`
  record is never reused by a later run — it says something about the run, not
  about the code. A **precondition** failure is the deliberate exception: the
  interpreter loading the source from outside the probed tree, or a runner that
  does not resolve, is a statement about every verdict in the run and still
  refuses it outright.
- **A prior verdict is no longer reused across a fault edit.** `probe` decided
  reuse from the source hash, the defender hashes and the defender set — never
  from the fault itself. So editing a fault's `find` or `replace` kept the
  verdict measured against the fault it replaced: a weakened fault held the
  `survived` it earned before, and a repaired anchor held `unverifiable`, with
  the evidence reporting a result nobody had measured against the file's
  current contents. `status` flagged the changed hash afterwards, but by then
  the evidence had already said something untrue — and for a tool whose
  premise is that a fault edit can never be invisible, that was the wrong
  default. Reuse is now also keyed on the fault's content hash; a prior record
  that carries none is probed again, because the cost of re-measuring is a run
  and the cost of the other direction is a verdict nobody took.
  Found by using the tool on itself: repairing two rotted anchors left both
  claims reporting `UNVERIFIABLE (reused)` on the next probe.

### Added

- **A survivor now has to prove the defenders execute the subject** (#74). A
  green baseline makes one failure mode structurally impossible — a misread
  runner cannot flatter the suite, because a kill requires the defenders to
  pass on unmodified source first. It says nothing about the opposite
  direction. If the fault is applied to code the test process never executes,
  the baseline is green, every probe run is green, and **every claim is
  reported SURVIVED**. That output reads as a devastating audit finding and is
  entirely false, and nothing in the run contradicts it, because every
  individual check passed.
  This is not hypothetical: a strict editable Python install registers a meta
  path finder that is consulted before `sys.path`, so the interpreter loads the
  original module while TestGuard faults the copy in its scratch worktree.
  Measured, not argued — a fault independently verified to fail 2 of 4 tests
  reported `4 passed`.
  A would-be `survived` is now charged one more run: the subject is replaced
  with content its loader cannot parse, and the defenders run once. Going red
  proves they execute it (`detail.negativeControl: "reached"`) and the verdict
  stands. Staying green proves they do not, and the verdict becomes
  `unverifiable` with reason `subject-not-executed`. Charged **only** on a
  survivor — a kill already proves the defenders reached the code — and cached
  per subject and defender set. Each runner supplies what "cannot compile"
  means for its language; one that cannot say does not guess, and no control is
  run.
  The predicate is *"the run did not stay green"*, not *"a test failed"*: an
  unparseable module usually fails to **load**, which the runner reports as an
  error with no tests run at all.

- **A runner pinned to one engine keeps every capability the module has.**
  `pinned()` rebuilt the runner as an explicit allow-list of properties, so
  `--runner pytest` and `--runner unittest` silently lost the negative control
  that `--runner python` has: a survivor probed through either flag was never
  checked, and an unreachable subject reported `survived` exactly as before.
  Found by the Python fixture, not by the unit test, which iterated the four
  runner modules rather than the registry the tool actually resolves through —
  it was checking the code that was written instead of the code that runs. The
  test now iterates `RUNNERS`, which is what makes the next capability added to
  a runner fail loudly instead of quietly.

- **`--progress auto|tty|plain|ndjson|none` on `probe`** (#68). A probe used
  to print its stage line only when `stderr` was a terminal, so CI, a
  redirected log and an agent harness saw nothing at all for the whole run —
  indistinguishable from a hang, and a gate you cannot tell from a hang is a
  gate people start killing.
  The carriage-return rewriting is a *rendering* choice, not a reason to
  withhold the information. `auto` (the default) keeps the rewritten line at a
  terminal and prints append-only lines everywhere else. `ndjson` emits one
  JSON object per line for stages **and** for verdicts as they land, so a
  machine can watch a probe without waiting for the document at the end.
  Progress always goes to **stderr**, so `--json` leaves stdout as one
  parseable document. `--quiet` and `--json` imply `none`; an explicit
  `--progress` overrides both, because an operator who asks for a stream of
  events has said what they want.
  Self-claims `TG-PROGRESS-NOT-ONLY-FOR-A-TTY`, `TG-PROGRESS-NEVER-ON-STDOUT`
  and `TG-PROGRESS-EXPLICIT-WINS`, all probed and killed.


- **`--cost`, on `probe` and `claims`** — what the defenders actually cost,
  per claim and per defender file, read back out of the `durationMs` the
  probe already records. It re-measures nothing and spawns nothing.
  A probe's wall clock is `(baseline runs + faults × --confirm) × the cost of
  the claim's defender SET`, per claim, so one slow acceptance test named by
  five claims is paid for thirty times — and until now nothing in the output
  said which file that was. The report names it, under **shared defenders**,
  with the claims that pay for it.
  Per-file figures are an **upper bound, not a share**: a run executes the
  whole defender set at once, so the runner never says how much belonged to
  which file. They overlap by construction and do not sum to the total, which
  the report says on its own face. Only `totalMs` is additive.

- **DocGuard governs this repository's documentation.** Six canonical
  documents under `docs-canonical/` — architecture, data model, security,
  test spec, environment and requirements — written against v0.6.0 rather
  than generated as templates, plus `DRIFT-LOG.md` for deliberate,
  recorded deviations. Every validator passes: structure, doc sections,
  changelog, test spec, environment, security, freshness, traceability,
  docs-coverage, document lifecycle and TODO tracking. Structural maturity
  99/100.
- **Requirements are traceable to tests.** Fourteen functional and eight
  non-functional requirements, each carrying an `@req` annotation in the
  test that verifies it, and a traceability matrix that must agree with
  those annotations. 27/27 traceability checks pass.
- **Doc drift is caught automatically, not reviewed by hand.** `ci.yml`
  runs `docguard guard` on every pull request — authoritative, unbypassable
  and visible in review — and reports the maturity score without gating on
  it. `.pre-commit-config.yaml` gives contributors the same checks locally,
  opt-in per clone, alongside the claims check, the change gate and the
  probe on pre-push.
- Every configuration file in the repository is now documented in
  `ARCHITECTURE.md`, including the distinction between
  `.pre-commit-hooks.yaml` (what we publish for consumers) and
  `.pre-commit-config.yaml` (what contributors to this repository use).
  README gains the `Usage` section the Standard README spec expects.
- **A Python runner** (`--runner python|pytest|unittest`, and `auto` when no
  JavaScript runner resolves). `pytest` when the project's interpreter can
  import it, stdlib `unittest` when it cannot; the engine that actually ran is
  what `run.runner.name` records, and `--runner pytest` / `--runner unittest`
  pin the choice and fail rather than fall back. **Nothing is installed into
  the project under test**: the reporters ship inside TestGuard and reach the
  interpreter through `PYTHONPATH`, so a codebase whose test dependencies are
  the standard library stays one. A `.py` defender runs under Python whatever
  the project runner is, so one claim can be defended by a vitest test and a
  pytest test at once.
- `--python <path>` (or `TESTGUARD_PYTHON`) names the interpreter. Otherwise:
  the active `VIRTUAL_ENV`, then the project's `.venv`/`venv`/`.env`, then
  `python3` on PATH. An interpreter you name is the only one tried — TestGuard
  never quietly substitutes another, which would change what the tests ran
  against without changing anything the evidence says.
- **An import-provenance precondition, and `detail.targetNotImported`.** A
  green baseline proves the harness is not reporting everything as broken. It
  proves nothing about the opposite direction, and Python can reach it: a
  strict editable install puts an import hook ahead of `sys.path`, so the
  interpreter loads the original file while TestGuard faults the copy. The
  baseline stays green, every claim is reported `SURVIVED`, and the result
  reads as a devastating finding while being entirely false. With the fault
  applied, TestGuard now asks which file was actually imported: loaded from
  outside the tree being probed **refuses the run**; never imported at all is
  recorded as `detail.targetNotImported` and warned about, because an import
  in a branch the fault does not reach is legitimate.
- **`target-attribute-patched`**, a new defender signal. `patch("pkg.mod.fn")`
  is not `vi.mock("./mod")`: it replaces one attribute, so the file still
  detects a fault anywhere else in that module. Applying the JavaScript rule
  would have dropped such files and reported `nocover` for well-defended
  claims. Only a patch of the module itself removes a defender; an attribute
  patch keeps it and names the attributes.
- Python fault producers for `testguard scaffold`: `condition-forced`,
  `statement-deleted`, `return-altered`, `literal-changed`, `call-removed`,
  `field-dropped` and `argument-swapped`, in Python syntax. A statement is
  removed by replacing it with `pass` rather than deleting the line, and a line
  that leaves a bracket open is never removed — both because a fault that
  cannot compile is a probe run that says nothing about the tests.
- Python defender discovery, mock-awareness and blast radius: matched by module
  name, the way Python itself matches, so `import`, `from … import`, aliases,
  relative imports and `importlib.import_module` all resolve.
- `fixtures/known-answer-python/`: sixteen faults covering every verdict, each
  verified by hand before it became the oracle, and reproduced under **both**
  engines.

### Changed

- **The self-probe gate no longer runs a fifty-second acceptance test thirty
  times.** Five claims named `test/probe.fixture.test.mjs` as their only
  defender, which is what made the release gate take ~24 minutes. The
  decisions those claims are about — how escalation attributes an undeclared
  killer, what counts as a measurable run for the flake rate, which binary a
  runner invokes, what makes a fault edit visible — are rules you can state in
  three lines, and none of them needs a fixture to falsify. They are now pure
  functions in `src/probe/attribution.mjs` and exported `argvFor` builders in
  the runners, unit-tested in `test/attribution.test.mjs` (~0.5s).
  This mirrors why `classify()` has always been pure: the order of its checks
  *is* the spec, and every branch should be falsifiable without a runner.
  No claim was weakened to get there. Each re-pointed claim was re-probed and
  still **kills** its faults; two of them SURVIVED on the first narrowing
  attempt, which is exactly the failure mode `--cost` now makes visible before
  someone ships a cheaper, weaker gate.
  **Measured on the same machine, serially, from scratch: 24.1 min → 9.6 min**
  (68 faults, 68 killed, 0 unproven). `--cost` names what is left: the jest
  and replay suites now dominate, at 207s and 148s of defender time.

- Style exceptions in the canonical documents are declared with a reason
  (`docguard:quality ... off — why`) rather than satisfied by rewording.
  This tool is defined by what must not happen — no network, no telemetry,
  never optimistic under uncertainty — and stating those positively would
  misdescribe them. A declared, reasoned exception is auditable; contorted
  prose is not.
- `--runner` accepts `python`, `pytest` and `unittest`; `--runner auto` tries
  vitest, then jest, then python. A JavaScript project with neither vitest nor
  jest installed now also reports why Python did not resolve.
- The GitHub Action and the GitLab template take `runner` and `python` inputs.

### Fixed

- `gate --changed` treated a changed `.py` file as `non-source` and excluded it,
  so it could never be reported as uncovered. Python is source; Python test
  files (`test_*.py`, `*_test.py`) are tests.
- `walk()` descended into `.venv`, `venv`, `site-packages`, `__pycache__`,
  `.tox`, `.nox` and the pytest/mypy/ruff caches. Every `test_*.py` of every
  installed package was collected as a test file of the project under probe.
- `testguard claims` printed a JavaScript comment marker (`// unasserted:`)
  when suggesting how to annotate a mock in a Python file.
- A `--runner-cmd` whose reporter emits something other than the jest-compatible
  JSON shape produced `unverifiable / defenders-failed-to-load` with no message
  at all. The verdict was already safe — a report with no recognised tests is a
  non-green baseline, never a pass — but nothing said why. It now names the
  mismatch.

## [0.6.0] - 2026-09-17

Everything the field asked for. Two independent field reports on private
AI-authored codebases drove eleven issues; this release closes all of them,
alongside the roadmap work that landed beside it.

**Read this before upgrading.** Defender discovery is now mock-aware: a test
that `vi.mock`s or `jest.mock`s the subject can detect no fault in it and is
no longer counted. Claims defended only by such tests therefore move to
`NOCOVER`, which is the truth those verdicts always should have told. Expect
new findings on the first probe after upgrading, and re-freeze your baseline
once you have read them — they are not regressions in your code, they are
blind spots that were previously invisible.

### Added

- **`testguard mcp`** — the operating loop, served over the Model Context
  Protocol on stdio, so it survives a change of agent harness. The loop has
  lived in a Claude Code skill and a session-start hook, and both vanish the
  moment the harness is Cursor, Codex or whatever comes next. Five tools,
  all **read-only**: `testguard_status`, `testguard_brief`,
  `testguard_claims`, `testguard_evidence` and `testguard_next_command`.
  **No tool runs a probe** — a probe is long-running, budgeted and the
  person should see it happen, so `next_command` returns the shell line
  instead; and no tool writes a file, because editing a claims file through
  a connector would defeat recording every fault edit. The server declares
  only a `tools` capability, and a tool that throws returns an `isError`
  tool result rather than a protocol error, so one bad call never costs the
  connection.
  Hand-written against a pinned protocol version rather than built on the
  official SDK: this tool keeps its single exact-pinned runtime dependency,
  and the surface is three methods that will not grow. The tests speak the
  wire format to a real child process and check every tool against the CLI's
  own `--json` output, so the two cannot drift.
  `init --mcp` prints the config for Claude Code, Cursor and Codex — printed,
  never written, because a harness config is the person's file. Self-claims
  `TG-MCP-IS-READ-ONLY` and
  `TG-MCP-TOOL-FAILURE-IS-NOT-A-PROTOCOL-ERROR`. (#30)

- **Contention detection and `--serial`** (#26). `probe` looks for other test
  runners before the first run, warns naming their pids, and records them on
  the evidence (`run.contention`) — a contended machine turns a slow suite
  into a `TIMEOUT` or `FLAKY-DEFENDER` verdict about the load, not the claim,
  and a later reader of that verdict can now tell. `--serial` runs one test
  file at a time (`--no-file-parallelism`, `--runInBand`, `--workers=1`) and
  is recorded as `run.serial`. Best effort by design: an unreadable process
  list is no detection and never fails a probe.

- **`claims --since <ref>`** — a claim that disappeared was invisible to every
  other check: `probe` verifies what is there, `gate` sees the file covered by
  another claim, `status` says clean. Since deleting a claim is cheaper than
  weakening its fault (which `changedFaults` already surfaces), removal is now
  reported: `removed-claim` and `removed-fault` gate, a rename that keeps the
  statement verbatim is `renamed-claim` and does not, and where evidence exists
  the finding names the verdict the claim last had. Excused by a `claim` entry
  in `testguard.ignore.json` with a reason, with expiry honoured as everywhere
  else. This repository's CI runs it on its own pull requests. Found the hard
  way: a `--theirs` conflict resolution dropped two self-claims during this
  release and nothing noticed. Self-claim `TG-REMOVED-CLAIM-IS-A-FINDING`. (#57)

- **`testguard replay --since <range>`** — would this suite have caught the
  bugs that already escaped? For each fix commit in the range (one that
  changes source *and* a test together), it reverts only the source to the
  parent in a scratch worktree, removes the test the fix shipped, and runs the
  tests that import the reverted code: `caught`, `blind`, `nocover`, `flaky`
  or `unverifiable`. One patch counts once (`git patch-id`). It reports and
  never gates — a bug that escaped is history, not a regression in this
  change. An injected fault is one somebody thought of; a bug that shipped is
  ground truth, with no equivalent-mutant argument to have about it.
- **Fault-class labelling and the first calibration.** Each replayed bug is
  labelled with the injected-fault class its diff most resembles — the
  scaffold producers read in reverse, deterministic, `other` rather than a
  guess — and a `calibration` document is written beside the replay one:
  per class, the share of real escaped bugs the suite missed, with a Wilson
  interval and n. Only `caught` and `blind` carry information; the rest are
  excluded from both sides. `calibration.schema.json` has had no producer
  until now. The open question it exists to answer — does a calibration
  learned on a repository with history transfer to a greenfield one — stays
  open; this is the instrument, not the answer. (#35)
- New spec kind **`replay`** (`replay.schema.json`), with semantic rules:
  `caught` needs every run to fail by assertion, `blind` needs every run to
  pass, `flaky` needs runs that disagree, `nocover` cannot have run tests,
  and a duplicate patch-id is rejected. Conformance example plus two
  must-reject documents. Self-claims
  `TG-REPLAY-FLAKY-IS-NEVER-CAUGHT`, `TG-REPLAY-DEDUPES-BY-PATCH`,
  `TG-CALIBRATION-EXCLUDES-UNINFORMATIVE` and `TG-LABEL-NEVER-GUESSES`.

- **`baseline --restamp`** (#25). A baseline frozen from `--include-dirty`
  evidence now records the snapshot commit and, once you commit, a clean
  `probe` plus `--restamp` moves its `head` to that commit — only when the
  fingerprints are identical and the tree is clean; a frozen contract is
  never silently rewritten. `status` gains informational `notes` (never a
  state): a baseline frozen from a snapshot or a dirty tree that predates
  HEAD, or one whose head is not an ancestor of HEAD.


- **Mock-aware defender discovery** (#20). A test file that `vi.mock`s /
  `jest.mock`s the target cannot detect any fault in it and is no longer a
  discovered defender; `NOCOVER` now means "no test imports this source
  without mocking it". The evidence lists such files under
  `defenders.mocking` (a *declared* defender that mocks the subject stays,
  and is listed, as a broken evidence chain); `claims` prints the split
  (`18 import · 16 mock · 2 can detect`).
- **`mocked-never-asserted`** (#21): a static signal for a test that mocks
  the target and never `expect(...)`s anything imported from it — the exact
  signature of an escaped bug in a field report. Recorded on the evidence
  (`defenders.signals`), printed by `claims`, carried into the brief's hints.
  `// unasserted: <why>` above the mock silences it visibly
  (`unasserted-annotated` with the reason).
- Alias resolution follows tsconfig `references` (the Vite layout, where
  `paths` live in `tsconfig.app.json`) and reads vite/vitest `resolve.alias`
  as text, so importers from nested `__tests__/` directories are found.
- Both known-answer fixtures gain a claim whose only importing test mocks
  the module: expected `NOCOVER`, with the mocking file and the signal
  recorded.

- **`testguard admit <test-file> --claim <ID>`** — the two-gate rule as a
  named verb. Sugar over `probe --claim <ID> --include-dirty --no-escalate`:
  the named test must be a declared or discovered defender of the claim
  (exit `3` otherwise, with the `defendedBy` line to add); `ADMITTED`
  (exit `0`) only when every fault of the claim is `killed` N/N on defenders
  that were green N/N unmodified; anything else is `NOT ADMITTED` (exit `1`)
  and names the first blocking fault with the hint the brief would give.
  `--fault <FID>` judges one fault, `--confirm 1` gives a provisional
  `ADMITTED?`, `--json` returns `{admitted, provisional, faults[], evidence,
  command}`. Evidence goes to `.testguard/evidence-partial.json`; nothing new
  in the evidence schema. The market's acceptance signal for a generated
  test is "compiles, passes, raises coverage"; this one is "fails when the
  claim is false", and it is now one command. `status.next` for `unproven`
  and the installed skill's fix loop point at it. Self-claim
  `TG-ADMIT-NEEDS-ALL-KILLED`.

### Changed

- **`init` installs the agent layer at the git root** (#23): the skill,
  the session-start hook and the `AGENTS.md` section go where agent
  sessions run; the `.gitignore` lines stay beside the claims file. A
  second project in the same repository adds a hook line and an
  `AGENTS.md` bullet; `--here` keeps the old placement. A written file
  that `.gitignore` swallows is reported (exit 1), never offered for
  commit.
- **The session-start hook resolves an installed `testguard` and contains no
  form of `npx`** (#24): the project's `node_modules/.bin`, then the git
  root's, then `command -v testguard`, then nothing — it exits 0 with no
  output rather than break a session. Any earlier npx hook, `-y` or
  `--no-install`, is replaced on the next `init`. The brief's first line
  names the install that answered.

  `--no-install` is **quiet, not offline**, which is why it is gone too:
  measured, `npx --no-install --loglevel=http testguard-cli --version` in a
  project with nothing installed logs
  `npm http fetch GET 200 https://registry.npmjs.org/testguard-cli`, and
  against an unreachable registry it exits non-zero. npm resolves the
  packument before deciding not to install.

- `probe` honours an explicit `--ref` (even `--ref HEAD`) when defender or
  target files are dirty, and gains `--ignore-dirty` for the implicit HEAD
  (#19). Both warn with the file names and record them in the evidence as
  `repo.ignoredDirty` (spec: new optional field; a snapshot run can never
  carry it). The refusal stays for the implicit HEAD without the flag — that
  is the silent-mismatch trap the check exists for.

- CI: TestGuard's self-probe runs on one Node leg instead of three, without
  escalation, and restores the previous run's evidence from the cache so
  unchanged claims reuse their verdicts. The verdicts do not depend on the
  Node minor; the from-scratch probe was ~14 minutes per leg.

### Fixed

- **The README described a hook the code no longer writes.** Three passages
  still documented the `npx --no-install` fallback that this release removes,
  one of them repeating the "never fetches from the network" wording the
  measurement above disproves — in the security-relevant paragraph, in a
  release about detection power. Corrected, and now checked mechanically:
  every `||`-chained `brief --text` command in the README must be one
  `hookCommand()` actually emits, and the phrase "falls back to npx" is
  banned outright. Both regressions were verified to fail the check before it
  was accepted. Self-claim `TG-README-HOOK-MATCHES-THE-CODE`.
- **A claim can be defended and still over-promise, and no probe can catch
  that.** `TG-INIT-HOOK-NO-NETWORK` was killed 3/3 on every run while the
  code it guarded could still reach the registry: the fault matched the
  code, the code matched the test, and the *statement* was the thing that
  was wrong. Fault injection measures whether a test would notice the code
  changing; it cannot measure whether the sentence a human wrote is true of
  the world. That is the standing limit of this method, and the only remedy
  is reading claims against reality — which is what happened here. The
  statement and its fault were corrected together.
- **The session-start hook now contains no form of `npx`.** It fell back to
  `npx --no-install`, and `--no-install` is quiet rather than offline:
  measured, `npx --no-install --loglevel=http testguard-cli --version` in a
  project with nothing installed logs
  `npm http fetch GET 200 https://registry.npmjs.org/testguard-cli`, and
  against an unreachable registry it exits non-zero. npm resolves the
  packument before deciding not to install. The fallback is now a
  `command -v` lookup, which covers a global install with no network at all.
  `TG-INIT-HOOK-NO-NETWORK` was defended while its statement over-promised;
  the statement and its fault are corrected together.
- The PATH branch is braced. `a || b && c` binds as `(a || b) && c` in sh, so
  the unbraced form printed the brief **twice** whenever the local binary
  succeeded. The tests now execute the hook in all three cases (local, PATH,
  neither) rather than matching its text.
- `init` recognises an earlier `npx --no-install` hook as well as `npx -y`,
  and its which-project check no longer mistakes `brief --text 2>/dev/null`
  for a hook belonging to a directory — that misfire meant a legacy root hook
  was never replaced.


- **`replay` scopes to the project directory.** In a monorepo a fix commit
  routinely touches several packages; the harness kept the out-of-project
  files in the revert, so every cross-package fix came back
  `revert-did-not-apply` — a tooling failure wearing the costume of a
  verdict. Found on a real corpus, where it was two of the first three
  commits. A commit with no source-and-test pair inside the project is no
  longer a candidate at all. Self-claim `TG-REPLAY-SCOPES-TO-THE-PROJECT`.
- **`replay` reverts a file the fix ADDED by removing it**, and calls a commit
  whose source is entirely new `no-prior-version` rather than a failed revert.
  A fix routinely adds a helper as well as changing a module, and a file that
  did not exist at the parent cannot be checked out of it: on a real corpus
  this turned **nineteen of forty** commits into `revert-did-not-apply` — a
  tooling failure reading as a verdict and hiding every real result behind it.
  An addition is not a bug the suite could have caught, so it never enters a
  calibration. Self-claim
  `TG-REPLAY-ADDED-FILE-IS-REMOVED-NOT-CHECKED-OUT`.
- `replay --out <path>` now writes the calibration beside it rather than into
  the project's `.testguard/`: the two documents are one result and splitting
  them loses the pairing.

## [0.5.0] - 2026-09-17

The change gate: unclaimed code is now a finding.

### Added

- **Playwright runner, selected per file** (#15). A defender under
  `playwright.config.*`'s `testDir` runs under Playwright whatever the
  project runner is; one claim may list a unit test and a browser spec, and
  the evidence records `defenders.byRunner` and `run.runners`. Playwright's
  statuses map onto the verdict rules: `timedOut` is a timeout, never a
  kill; `flaky` (failed, passed on retry) is a non-green run, so a defender
  that only passes on retry is `FLAKY-DEFENDER` even though Playwright exits
  0. Runs from several runners merge pessimistically. `--runner playwright`
  selects it for a whole project. A browserless mixed fixture
  (`fixtures/known-answer-playwright`, with its own dependencies) is the
  oracle, verified by hand; a dedicated CI job runs it.
- **Two UI `scaffold` shapes**: `element-removed` (a one-line JSX element,
  self-closing or paired) and `handler-dropped` (an `on<Event>={…}` prop, on
  its own line or inline). Never inside tests, fixtures or migrations.

- **Two `scaffold` shapes and two fault classes.** `field-dropped` (#14):
  a field removed from an object that is returned, built by an arrow,
  assigned to a payload-ish name, passed to a persistence/transport call,
  or is a schema; an entry removed from an allow-list; a spread base dropped
  from a merge. Only lines that can go on their own; never inside tests,
  fixtures or migrations. `argument-swapped` (#22): a call kept with its
  parameter-derived first argument swapped for `undefined` (and `{}` when
  the argument is a call) — the seam fault a field report found behind an
  escaped bug that no earlier shape could express. The known-answer fixture
  gains one of each, verified by hand: the dropped `content` field
  **survives** (the same `objectContaining` blind spot as the exhibit), the
  swapped argument is killed.

- **`testguard gate --changed <ref>`** — the change gate. Every escaped
  defect in the field reports was a *claim gap*: the feature shipped green
  with zero claims, and `probe` is silent about unclaimed code by
  construction. `gate` measures the files changed since
  `merge-base(ref, HEAD)` (or in the working tree with `--include-dirty`)
  and exits `1` when any changed source file carries no fault, does not
  resolve as a defender (test files), and is not excused by an unexpired
  `path` entry in `testguard.ignore.json`. Every reliance on an ignore entry
  is printed with its reason; expired entries excuse nothing. Non-source
  files and documented never-claimed patterns are excluded and listed
  (`--explain`, `--exclude <glob>`); `--strict` fails a change that
  evaluated nothing. The base branch is detected in GitHub Actions and
  GitLab CI (`TESTGUARD_CHANGED_REF` overrides). A new spec kind,
  `gate.schema.json`, with conformance examples.
- **`status --changed <ref>`** — a new state `unclaimed-changes` and action
  `claim` that precede every evidence state; `next.file` names the first
  unclaimed file. `brief` renders unclaimed files before the findings, and
  briefs them even when there is no evidence yet.
- `testguard.ignore.json` at the repository root: TestGuard's own excused
  paths (dispatch, thin command wrappers, rendering), with reasons.
- Nine new self-claims: the gate, status and brief invariants, explicit
  `--changed` being required, `init` idempotency, and — because the gate
  flagged it on its own pull request — the release version-sync check,
  which had no test before. The gate runs on this repository's own pull
  requests.
- GitHub Action `command: gate` with a `changed-ref` input; pre-commit hook
  `testguard-gate`; a GitLab CI template under `packaging/gitlab/` with
  `testguard:gate` (merge request pipelines, measured against
  `CI_MERGE_REQUEST_DIFF_BASE_SHA`) and `testguard:probe`.

## [0.4.0] - 2026-09-17

### Added

- **jest runner.** `--runner vitest|jest|auto` (default `auto`: the first
  that resolves in the project). jest runs with `--ci --json --runTestsByPath`
  so file arguments are exact paths, not regexes; its `Exceeded timeout`
  wording is recognised as a timeout, never a kill; `__tests__/` files are
  collected for escalation. `run.runner.name` records which runner produced
  the evidence.
- A CommonJS edition of the known-answer fixture (`fixtures/known-answer-jest`)
  with the same claims and the same expected verdicts; the acceptance suite
  and CI prove jest against it exactly as vitest is proven against the ESM
  one.

### Changed

- Runners are now modules behind one interface (`src/probe/runners/`); the
  vitest path is unchanged and still reproduces its oracle.

## [0.3.1] - 2026-09-17

Dogfooding `init` and `status` on this repository.

### Fixed

- `init` no longer adds per-file `.gitignore` lines to a project that already
  ignores `.testguard/` wholesale; it notes instead that `baseline.json` is
  meant to be committed.
- The brief no longer says "everything is new" when nothing is unproven.

### Changed

- This repository now carries its own `AGENTS.md` TestGuard section, written
  by `testguard init`.

## [0.3.0] - 2026-09-17

The agent operating layer. TestGuard is meant to be run by AI agents; this
release gives them one source of truth, an installable loop, and makes the
one cheap way to game it visible.

### Added

- **`testguard status --json`** — the machine entry point. A new spec kind
  (`status.schema.json`): `state` (no-claims · unprobed · evidence-stale ·
  provisional-only · unproven · clean) and the one `next` action, computed
  from claims, evidence, baseline and the working tree. Exit 0 clean, 1
  unproven/stale, 2 nothing to probe yet.
- **`testguard init`** — installs `.claude/skills/testguard/SKILL.md`, the
  `brief --text` SessionStart hook (merged into an existing
  `.claude/settings.json`), an `AGENTS.md` section and the `.gitignore`
  lines. Idempotent; `--force` replaces the skill.
- **Fault edits are visible.** Evidence records `subject.contentHash`;
  `status` lists `changedFaults` (a fault edited after it was probed, with
  its previous verdict) and makes `review-fault-change` the next action when
  the edited fault had survived. Gate rule 8. Self-claim
  `TG-FAULT-EDIT-VISIBLE`.
- `--json` on every command; `probe` and `baseline` emit the status document
  plus their result. `brief` carries `next` and prints it.

## [0.2.1] - 2026-09-17

### Added

- **Provisional verdicts** (#5). A run with `--confirm` below 3 declares
  `run.provisional: true` — a spec field whose equivalence with
  `confirmRuns < 3` the validator enforces both ways. Provisional verdicts
  print with a `?`, the summary is prefixed `PROVISIONAL`, a warning is
  printed on stderr, evidence is written to `.testguard/evidence-provisional.json`
  so the canonical file only ever holds confirmed runs, `brief` warns at the
  top, and `baseline` refuses provisional evidence unless
  `--allow-provisional`. A confirmed prior verdict is never reused by a
  provisional run, nor the reverse.

## [0.2.0] - 2026-09-17

### Added

- **`testguard scaffold <file>`** — mechanical fault producer (#6). Proposes
  the five shapes both field reports found behind ~80% of hand-written
  faults: guard forced false, single-line guard or state change removed,
  `return <check>` → `return true`, security literal weakened, check call
  removed. Every proposal is an exact-line anchor with `expectHits` and
  `occurrence` computed from the file (verifiable by construction; anything
  `locate()` would reject is never emitted), `producedBy: derived`,
  `defendedBy` prefilled from the tests that import the module, grouped
  under a preceding `@claim` annotation or by enclosing function.
  Statements are `TODO:` placeholders; the output is a draft under
  `.testguard/`, never the claims file. `--claim <ID>` puts everything under
  one claim and copies it if it exists; `--json` prints instead.
- Self-claim `TG-SCAFFOLD-ANCHORS-HIT`; install smoke exercises `scaffold`.

## [0.1.3] - 2026-09-17

From a second field report on a real codebase (456 tests, 27 claims, 35
faults; 13 survived on the first run, two critical claims with zero coverage).

### Fixed

- **Worktree mode probed HEAD while reading the claims file from the working
  tree**, so uncommitted defender changes were silently ignored — the same
  survivors came back with no hint why. `probe` now refuses (exit 2) when any
  resolved defender or fault target has uncommitted changes, naming the files
  and the commit it would have probed. Every summary names the commit probed.
- `killed-by-undeclared-tests` never said which tests killed the fault; the
  author could not fix `defendedBy` without grepping the suite. Evidence now
  carries `detail.undeclaredKillers` and the CLI names the files.
- `anchor-ambiguous` did not say how many hits; `detail.anchor { hits,
  expected }` is recorded and printed.
- A replacement with an unbalanced paren was `suite-failed-to-load`, not
  `replacement-does-not-compile`: esbuild/vitest wording is now matched.
- The claims schema promised defender discovery for an absent `defendedBy`;
  the tool answered `nocover`. Discovery is implemented: the test files that
  import the fault's target (relative or alias), recorded as
  `defenders.discovered`. `nocover` now means exactly "no test file imports
  this source".
- `baseline.json` records `dirty`, as evidence already did.

### Added

- `--include-dirty`: snapshot the working tree (tracked edits and untracked,
  non-ignored files) into a throwaway commit and probe that. HEAD, index and
  the user's tree are never touched; `run.repo.snapshot` records the commit.
- A one-line progress indicator on stderr (TTY only) so a minute of silence
  is not mistaken for a hang.
- Fixture: a claim with no `defendedBy` whose defender is discovered.

### Changed

- **Default output shows only unproven faults plus a killed count.**
  `--verbose` restores the full stream.
- The `survived` hint reminds the author to check that the fault is
  observable at all before writing a test for it.
- README: `$schema` path for consumers, `min-release-age` note, the
  worktree-vs-working-tree rule, `brief` writes `brief.json` by default.

## [0.1.2] - 2026-09-17

From a field report on a real codebase (63 test files, 458 tests, 39 faults).

### Fixed

- **A runner that cannot be resolved was reported as `FLAKY-DEFENDER`.** In
  the scratch worktree, a symlinked `node_modules` (the sibling/auto-worktree
  layout) was invisible, vitest failed to load, and the load error was
  classified as flaky tests — blaming the wrong party. Symlinked
  `node_modules` are now linked to their resolved target; the runner is
  checked before any verdict and an unresolvable one is a precondition
  failure (exit 2) with the fix in the message; defenders that fail to
  *load* during a baseline are `UNVERIFIABLE` (`defenders-failed-to-load`),
  never flaky.
- **Blast radius ignored path aliases.** `tsconfig`/`jsconfig` `paths` (with
  `baseUrl` and relative `extends`) and `package.json#imports` are resolved,
  so a module imported 83 times via `@/…` no longer ranks as if nothing
  imported it. Bare package specifiers remain ignored, as documented.
- Summary said "N unproven claims" when N counted faults; it now reports
  unproven faults *and* the distinct claims they belong to.
- `testguard claims` never showed which claims carry a `@claim` annotation;
  it now reports the count and marks each annotated row.
- Piping output to a closed reader (`testguard claims | head`) no longer
  crashes with an `EPIPE` stack trace.

### Added

- `--claim <ID,ID>` probes only the named claims and writes
  `.testguard/evidence-partial.json`, keeping the canonical evidence intact —
  turns a fix-loop iteration from minutes into seconds.
- `--runner-cmd "<cmd>"` with `{files}` and `{out}` placeholders for
  monorepos, custom configs and other package managers.
- `--node-modules <dir>` (or `TESTGUARD_NODE_MODULES`) to link a specific
  `node_modules` into the scratch worktree.

### Changed

- The `--in-place` precondition message says what it means: only fault
  target files must be clean; test files may be dirty.
- `testguard baseline` prints the two `.gitignore` lines for the regenerated
  files instead of leaving it to the README.
- With no baseline, the ranked block is not printed a second time under the
  per-fault stream.
- `--quiet` is documented precisely.
- Staged Homebrew formula carries the sha256 of the published 0.1.1 tarball.

## [0.1.1] - 2026-09-17

### Fixed

- **0.1.0 did not run when installed.** `ajv`, which validates every document
  against the spec, was declared as a devDependency, so `testguard` crashed on
  startup from npm, `npx`, `pip` and Homebrew. It is now an exact-pinned
  runtime dependency — the project's one dependency.
- CI and the release job now pack the tarball, install it into a scratch
  project with production dependencies only, and run the CLI from there
  (`npm run test:install`). The suite alone runs from the checkout and could
  not see this class of defect.

### Changed

- Homebrew formula carries the sha256 of the published tarball; description
  shortened to satisfy `brew audit --strict`.

## [0.1.0] - 2026-09-17

First release. A claim verifier, not a test generator.

### Added

- **Contract spine** (`spec/`): six shared JSON Schemas — claims, evidence,
  baseline, ignore, calibration, brief — identified as `urn:guard-spec:v1:*`,
  with a validator that enforces the semantic rules a schema cannot express,
  a single fingerprint derivation, `GATE-SEMANTICS.md`, and a conformance
  corpus (one valid document per kind, 22 must-reject documents).
- **`testguard claims`** — validates the claims file and reports drift
  against `@claim <ID>` annotations in source.
- **`testguard probe`** — applies each fault in a scratch git worktree,
  confirms the defenders green N times, runs them N times with the fault,
  escalates survivors to the whole suite with N-run attribution, restores,
  classifies into a closed verdict set (`killed`, `survived`, `nocover`,
  `unverifiable`, `timeout`, `fault-invalid`, `flaky-defender`), ranks, and
  writes evidence validated against the spec. `--ref` pins the probed commit.
  Verdicts are reused when the target, defenders and N are unchanged.
- **`testguard baseline`** — freezes every non-passing fingerprint so only
  new findings gate; severity floor via `--severity`.
- **`testguard brief`** — a ranked, capped `## TEST BLINDSPOT CONTEXT` block
  for an agent's session start; `--text` is hook-safe.
- **Known-answer fixture** with a genuine `objectContaining` blind spot and a
  case for every verdict; probed end to end in the test suite and in CI.
- **Self-verification**: `testguard.claims.json` states invariants of the
  tool itself, probed by the tool in CI.
- Distribution: npm (`testguard-cli`), PyPI wrapper (`testguard-cli`),
  GitHub Action, Homebrew formula (staged), pre-commit hooks.
