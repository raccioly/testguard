import { parseArgs } from 'node:util';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClaimsError } from './claims/load.mjs';
import { assertOutputFlags } from './util/out-path.mjs';
import { PreconditionError } from './probe/worktree.mjs';
import { UsageError, errorDocument } from './probe/precondition-error.mjs';
import { resolveScratchDir, withScratchBase } from './scratch-dir.mjs';
import { RUNNER_NAMES } from './probe/runners/index.mjs';
import { GitError } from './git.mjs';
import { InventoryError } from './util/glob.mjs';
import { SpecDocError } from './evidence/writer.mjs';
import { probeCommand } from './commands/probe.mjs';
import { claimsCommand } from './commands/claims.mjs';
import { baselineCommand } from './commands/baseline.mjs';
import { briefCommand } from './commands/brief.mjs';
import { scaffoldCommand } from './commands/scaffold.mjs';
import { statusCommand } from './commands/status.mjs';
import { initCommand } from './commands/init.mjs';
import { gateCommand } from './commands/gate.mjs';
import { replayCommand } from './commands/replay.mjs';
import { mcpCommand } from './commands/mcp.mjs';
import { admitCommand } from './commands/admit.mjs';
import { sweepCommand } from './commands/sweep.mjs';
import { concernsCommand } from './commands/concerns.mjs';
import { cleanCommand } from './commands/clean.mjs';
import { cleanOnStart } from './clean/orphans.mjs';
import { repoRoot } from './git.mjs';
import { scratchRoot } from './scratch-dir.mjs';
import { originPolicyRequest } from './probe/origin-policy.mjs';
import { assertionPolicyRequest } from './probe/assertion-policy.mjs';
import { draftAppendRequest, intentInputRequest } from './scaffold/request.mjs';
import { CONFIG_COMMANDS, projectOptions } from './config/project-config.mjs';

const VERSION = JSON.parse(readFileSync(join(fileURLToPath(import.meta.url), '..', '..', 'package.json'), 'utf8')).version;
const ISSUES = 'https://github.com/raccioly/testguard/issues';

export const USAGE = `testguard ${VERSION} — proves a test suite defends the claims a project makes

  testguard status [dir]     where the project is and the ONE next action; --json is the machine entry point
  testguard init [dir]       install the agent layer at the git root (skill, session-start hook, AGENTS.md section) and the .gitignore lines in [dir]
  testguard claims [dir]     list claims and drift; --check-anchors also verifies every exact anchor and replacement syntax
  testguard probe [dir]      inject each claim's faults, run its defenders, report what survived
  testguard baseline [dir]   freeze today's unproven findings so only new ones gate
  testguard brief [dir]      emit the blind-spot block for an agent's session-start context
  testguard gate [dir]       fail when a changed source file carries no claim and no excusing ignore entry
  testguard scaffold <file>  propose faults mechanically for one source file, as a draft claims document
  testguard sweep [dir]      propose faults for the changed source files that carry no claim, probe a bounded selection, and report what nothing noticed
  testguard concerns [dir]   the one-sentence scopes a sweep can be aimed by: where to look, and which shapes of break are relevant
  testguard mcp              serve the read-only status/brief/claims/evidence tools over MCP on stdio, so the loop works in any agent harness
  testguard replay [dir]     would this suite have caught the bugs that already escaped? Replays real fix commits and calibrates fault classes against them
  testguard admit <test> --claim <ID>   the two-gate rule as one verb: is this test green on HEAD and does it fail on every fault of the claim?
  testguard clean [dir]      remove the scratch trees and locks interrupted runs left behind; --dry-run lists them first

probe
  --claims <path>      claims file             (default: <dir>/testguard.claims.json). May live outside the project
                       (probe, claims, admit, status): fault files and defendedBy stay project-relative; evidence records
                       run.claimsSource {external, sha256}, never the path
  --confirm <n>        runs per verdict        (default: 3)
  --budget <ms>        wall clock per run      (default: 120000); a run over it is a timeout, killed (whole process tree) within 5 s more, so no run lasts longer than the budget plus 5 s
  --command-budget <ms> cooperative measurement deadline for probe, sweep, replay, or admit. Caps async children; expiry exits 2 and writes no partial result
  --partial-on-budget (probe) with --command-budget: when the budget runs out, stop starting work, restore every tree, and write
                       the document anyway. Faults fully measured keep their record; the ones in flight and not started
                       are unverifiable with reason not-reached-within-budget (they gate, and are never reused).
                       Written to --out or <dir>/.testguard/evidence-partial.json, never the canonical file or a baseline.
                       Exit 1 when the measured part already holds a gating finding (--json: run.failureKind
                       unproven+incomplete, the count a floor), otherwise 2. Not with --require-origin
  --out <path>         evidence file           (default: <dir>/.testguard/evidence.json)
  --baseline <path>    baseline to gate against (default: <dir>/.testguard/baseline.json if present)
  --severity <level>   gate only at or above   (default: low)
  --require-origin <kinds> complete confirmed probe only; repeatable comma-separated declared source kinds.
                       No kind authenticates independence. Policy failures ignore baseline debt and severity floors.
  --require-assertion-kill  fail (exit 1) when any kill was made only by an uncaught exception, never by an assertion.
                       The verdict stays killed; the policy names the faults. Also valid on admit.
  --ref <commit>       probe this commit in the scratch worktree (default: HEAD). An explicit --ref is honoured even when
                       defender/target files are dirty: a warning names them, the evidence records them (repo.ignoredDirty)
  --ignore-dirty       probe HEAD as committed although defender/target files are dirty (same warning and record)
  --claim <ID,ID>      probe only these claims; repeatable, order-preserving, and writes .testguard/evidence-partial.json
  --changed <ref>      probe only the claims the change since merge-base(<ref>, HEAD) can have affected: a fault's target, its defenders
                       or anything they import differs (a rename counts through its old and new path). Intersects with --claim and
                       writes .testguard/evidence-partial.json. A change git cannot measure (ref missing, no merge base, git failed
                       or timed out) exits 2 and probes nothing; it is never read as an empty change. Refused with --ref and
                       --in-place (exit 3). --json: run.scope.changed. --changed auto finds the base offline: the CI base
                       branch, the remote default branch, a differently named upstream, then the branch's own upstream
                       (the commits not pushed yet); with none of them it probes every claim and says so first. The pre-push
                       form adds --when-no-base skip, so a hook never starts a full probe.
  --when-no-base <full|skip|fail>  with --changed auto, when no base can be resolved: full (default) probes every claim and
                       says so first; skip prints one line, measures and writes nothing, exits 0 (the pre-push hook); fail exits 2
                       (kind no-base). A named base that cannot be measured, and any runner failure, still exit 2. skip: not with --json.
  --fail-on-empty-selection  with --changed: a change that selects no claim exits 2 instead of 0 (either way it says so and
                       lists the changed source files no claim covers: absence from the results is not a pass)
  --explain            with --changed: print which claims the change selects and why (file, glob, discovery, indeterminate),
                       a count per reason and the changed source files no claim covers; probes and writes nothing. exit 0,
                       or 2 when the change cannot be measured. --json: run.scope with explain: true
  --no-config          ignore testguard.config.json (also admit, sweep, replay, claims, status). Without it the file's keys
                       (runner, runnerCmd, reportFormat, testGlobs, python, nodeModules, typecheck, workers, faultWorkers, confirm, budget) are the
                       defaults: a flag typed, then TESTGUARD_PYTHON / _NODE_MODULES / _FAULT_WORKERS, win over the file.
                       An unknown key or wrong type exits 3; an uncommitted file is refused like a dirty defender
  --include-dirty      probe the working tree (a snapshot commit) instead of HEAD; uncommitted tests count
                       (without it, a dirty defender/target with the implicit HEAD is refused: the silent-mismatch trap)
  --verbose            also print each killed fault (default: only unproven ones, plus a count), and the time of each pre-flight phase on stderr
  --cost               (probe, claims) report what the defenders cost, per claim and per defender file
  --progress <mode>    auto|tty|plain|ndjson|none. auto rewrites one line at a terminal and prints
                       append-only lines everywhere else, so a redirected log and CI see progress
                       instead of twenty silent minutes. Always on stderr; ndjson also streams verdicts
                       --confirm below 3 is PROVISIONAL: verdicts print with "?", evidence goes to .testguard/evidence-provisional.json
  --runner <name>      vitest | jest | playwright | python | pytest | unittest | node-test | maven | gradle | karma | auto
                       (default: auto — first of vitest, jest, python that resolves. A defender under playwright's testDir
                       always runs under playwright, and a .py defender always under python, whatever the project runner.
                       python picks pytest when the interpreter can import it and stdlib unittest otherwise; pytest and
                       unittest pin that choice and fail rather than fall back. The engine that ran is what the evidence records.
                       maven, gradle and karma run a JVM or Angular project through its own build tool and read the JUnit XML it
                       writes; they are explicit only, and auto never picks them.)
  --runner-cmd "<cmd>" custom runner; must contain {files} and {out}, e.g. "pnpm vitest run {files} --reporter=json --outputFile={out}"
  --report-format <f>  how a --runner-cmd report is read: jest (default; the jest-compatible JSON) or junit (JUnit XML, one file or a
                       directory of TEST-*.xml / *.xml at {out}: Maven Surefire and Failsafe, Gradle, pytest --junitxml,
                       karma-junit-reporter, sf apex --result-format junit). Needs --runner-cmd; or reportFormat in testguard.config.json
  --test-glob <glob>   (repeatable; needs --runner-cmd) the tests of a suite the built-in globs do not list (JUnit, Apex, MUnit),
                       relative to the project, e.g. "src/test/**/*Test.java". The files they match join the test universe that
                       escalation asks beside every claim's declared defenders, and the globs are part of the universe hash
  --node-modules <dir> node_modules to link into the scratch worktree (or TESTGUARD_NODE_MODULES)
  --scratch-dir <dir>  every scratch worktree, temporary git index, runner report and runner cache goes under this existing,
                       writable directory (or TESTGUARD_SCRATCH_DIR); default: the OS temp directory. Missing or unwritable
                       refuses the run (exit 2). Also written: --out, and git's worktree metadata under .git. The tests under
                       probe run project code: this bounds where TestGuard writes, it is not a sandbox
  --typecheck[=<cmd>]  type check every fault before any test runs: a replacement that parses but does not type-check is
                       fault-invalid (replacement-does-not-typecheck) and costs no test run. Default command: the project's own
                       tsc --noEmit -p tsconfig.json --incremental (never a bundled compiler; a project without a tsconfig
                       or a resolvable typescript needs <cmd>). <cmd> is an argv, never run through a shell. The unmodified
                       tree is checked first: not clean is a precondition error (exit 2) naming the first diagnostic.
                       Non-TypeScript targets are recorded detail.typecheck: not-applicable
  --python <path>      Python interpreter for .py defenders (or TESTGUARD_PYTHON); a bare name is looked up on PATH.
                       Default: $VIRTUAL_ENV, then the project's .venv, venv, .env, then python3, then python on PATH.
                       Resolved against your working tree, never the scratch worktree.
  --workers <n>        maximum built-in runner workers (default: 1); Python remains serial
  --serial             one test process at a time: one runner worker even when --workers is higher (vitest
                       --no-file-parallelism, jest --runInBand, playwright --workers=1; pytest never loads xdist) and,
                       for probe, one fault at a time (--fault-workers 1). Only for a suite that cannot share the machine
  --fault-workers <n|auto>  (probe) faults probed at once, each in its own scratch worktree. Default auto: half the
                       CPUs, at most 4 (or TESTGUARD_FAULT_WORKERS); halved when other test runners are already busy.
                       Every kill rests on at least one run with no other fault in flight, and a suite that shares a
                       port, a database or a temp path across trees is detected and measured alone, so the default is
                       sound for any suite. Records keep claim/fault order. --in-place means 1
  --in-place           mutate the working tree instead of a scratch worktree
  --no-escalate        do not re-run survivors against the whole suite
  --no-bail            run every defender test on every probe run. By default a probe run (fault applied) stops at its
                       first failing test (vitest 3+ --bail=1, jest --bail, pytest and unittest after the first failed
                       test, playwright --max-failures=1 with one worker); node:test, maven, gradle, karma and
                       --runner-cmd never stop early. Baselines, the negative control and escalation always run every test. Recorded as run.bail
                       and part of the reuse key
  --whole-suite-escalation
                       re-run a survivor against every test, as before #261. By default the wider suite is limited to the tests
                       whose import closure holds the faulted file (plus any that can reach it without importing it, and the
                       whole suite when that cannot be told). Recorded as run.escalationScope and part of the reuse key
  --warm-runner        serve vitest runs from one long-lived vitest process per scratch tree instead of starting one per
                       run (vitest 3 or later resolved from the project, never with --runner-cmd). Enabled by default;
                       runs verify module-graph sources and target file hashes. Recorded as run.warmRunner and part of
                       the reuse key
  --no-warm-runner     disable the warm vitest process and run every invocation in a fresh process
  --no-reuse           re-probe claims whose inputs have not changed
  --allow-empty        adoption only: skip a valid empty claims file; writes no evidence; run gate separately
  --quiet              suppress the per-fault stream and ranked block; print only the summary and evidence path
  --json               the status document plus this run's result (records, newSinceBaseline, exitCode, scope, claims[]:
                       {id, result: proven|unproven|could-not-verify, faults: {counts}, reasons[]} keyed by claim id)

scaffold   --claim <ID> (put every proposal under this claim; copies it if it exists)  --out <path>  --json
           --from-document <local-text-path> OR --from-fix <full-commit-ID> inspects read-only authoring inputs;
           no positional sources or other options except --json/help/version. Stdout only; verification not performed.
           Document text is not emitted; fix counts retain exclusions. Next: supply independent intent, then review/probe.
           <source...> --into <existing-draft.json> --claim <ID> appends faults to supplied intent;
           --json previews without writes. Without --json, updates only that draft with private recovery.
           No --out/--claims or unrelated options; never canonical claims/evidence/baseline. Unproven until reviewed/probed.
sweep      --changed <ref> (required unless --save-paths; CI bases and a safe local default are detected)  --cap <n>
           --concern <ID>    aim the sweep by one of this project's concerns: its targets and its fault classes.
                             testguard concerns lists them. --save-paths is sugar for the built-in SAVE-PERSISTS
           --save-paths      sweep every file that WRITES TO STORAGE instead of the diff, and report the surface as the
                             denominator: "120 writes across 38 files, swept 12". A clean sweep over an unstated
                             denominator is a sample of unknown size, not a guarantee that saving works
           --include-dirty  --exclude <glob>  --confirm <n>  --budget <ms>  --command-budget <ms>  --workers <n>  --serial  --max <n>  --out <path>  --json
           --runner <name>  --runner-cmd "<cmd>"  --report-format <f>  --test-glob <glob>  --node-modules <dir>  --scratch-dir <dir>   runner selection and write boundary, as for probe
           --python <path>   Python interpreter for .py defenders (or TESTGUARD_PYTHON); a bare name is looked up on PATH
           the cold start: no claim and no concern needed. Everything it proposes is a DRAFT — it never writes testguard.claims.json,
           and its evidence never replaces .testguard/evidence.json. exit 1 on a fault that survived, or a file no test imports
           shapes: if-guard → if (false) · single-line guard/mutation removed · return <check> → return true
                   · security flag/window/cost literal weakened · verify/validate/check call removed
                   · field dropped from a payload/allow-list/schema/merge · parameter-derived argument swapped for undefined/{}
                   · one-line JSX element removed · on<Event> handler prop dropped
mcp        no options. JSON-RPC 2.0 over stdio; five READ-ONLY tools (status, brief, claims, evidence, next_command).
           Nothing here runs a probe: next_command hands back the shell line for you to run where the person can see it.
           Register it with your harness — testguard init --mcp prints the config for Claude Code, Cursor and Codex.
replay     --workers <n> (default 1)  --serial  --budget <ms> (per run)
           --since <range>   commit range to search for fix commits (HEAD~50..HEAD, a tag, origin/main..HEAD);
                             --changed <range> is accepted as an alias
           --max <n>         replay at most n fixes (default 20; they are slow: one worktree and N runs each)
           --confirm <n>     runs per verdict (default 3); a flaky failure reads as "the suite caught it", so mixed runs are never caught
           --command-budget <ms> cooperative measurement deadline; expiry writes neither replay nor calibration, so an unmeasured suffix cannot look clean
           --out <path>       replay document (default: <dir>/.testguard/replay.json); the calibration goes beside it
           --calibration-out <path>  write the calibration document here instead of beside the replay document
           --runner <name>  --runner-cmd "<cmd>"  --report-format <f>  --test-glob <glob>  --node-modules <dir>  --scratch-dir <dir>   runner selection and write boundary, as for probe
           --python <path>   Python interpreter for .py defenders (or TESTGUARD_PYTHON); a bare name is looked up on PATH
           reports, never gates: a bug that escaped is history, not a regression in this change
admit      --workers <n> (default 1)  --serial  --budget <ms>  --command-budget <ms>  --require-assertion-kill
           --claim <ID> (required)  --fault <FID> (one fault only)  --confirm <n>  --json
           --runner <name>  --runner-cmd "<cmd>"  --report-format <f>  --test-glob <glob>  --node-modules <dir>  --scratch-dir <dir>   runner selection and write boundary, as for probe
           --python <path>   Python interpreter for .py defenders (or TESTGUARD_PYTHON); a bare name is looked up on PATH
           ADMITTED (exit 0) only when every fault of the claim is killed N/N by defenders that are green N/N; anything else is NOT ADMITTED (exit 1) and names the first blocking fault
           the test must be a declared or discovered defender of the claim (exit 3 otherwise); evidence goes to .testguard/evidence-partial.json
gate       --changed <ref>   measure the change since merge-base(ref, HEAD); auto-detected in GitHub Actions / GitLab CI
           --include-dirty   compare the working tree (staged, unstaged and untracked) instead of HEAD; needs a reference, so the pre-commit shape is: gate --changed HEAD --include-dirty
           --exclude <glob>  (repeatable) more files that never carry claims; --explain lists the defaults
           --strict          a non-empty change that evaluates nothing is a failure, not a note
           --ignore <path>   ignore file (default: <dir>/testguard.ignore.json; kind=path entries excuse files, with a reason)
           exit 0 every changed source file is claimed or excused · 1 unclaimed file · 2 cannot evaluate · 3 no reference
claims     --check-anchors   locate every fault without running tests; JS/MJS and Python replacements are syntax-checked in memory
           --typecheck[=<cmd>] with --check-anchors: also type check each TypeScript replacement, as for probe (a scratch worktree of the working tree)
           --annotate       read-only file-header preview (JS/TS/Python); --claim <ID,ID> selects claims
           --apply          explicit annotation writes, only with --annotate; retains private recovery on partial failure
           authoring is not verification; each invocation recomputes its plan. Results are stdout-only, never --out
           --json includes anchorChecks; exit 1 when an anchor is missing/ambiguous or a supported replacement does not compile
status     --json (exit 0 clean · 1 unproven/stale/unclaimed/invalid anchors · 2 nothing to probe yet)
           --evidence <path>  read this evidence instead of .testguard/evidence.json (e.g. CI's, fetched as an artifact); staleness is still computed from the recorded input hashes, and both commits are named
           --changed <ref>   also compute claim coverage of the change; unclaimed-changes then precedes every evidence state
init       --force (replace an existing skill file)  --here (keep the agent layer in [dir] instead of the git root)  --json
           writes .testguard/hooks/pre-push (probe --changed auto) and, when .husky/ exists, a block in .husky/pre-push;
           reports hooks and CI files that run probe --serial, a full probe on every push, an old pin or an old template
           --upgrade         rewrite TestGuard's own blocks (skill, AGENTS.md section, hooks, CI) to the current template
                             where nobody edited them; edited ones are reported, and --force replaces them
           --pin             also write the exact devDependency pin and the Dependabot/Renovate rule (without it they are only recommended; --upgrade never writes them)
           --activate-hook   make this clone run the pre-push hook: set core.hooksPath, or write a .git/hooks/pre-push that calls it and keeps the other hooks (without it init only reports)
           a hook file that already mentions TestGuard outside a managed block is the project's own: init leaves it alone and prints the block (--force adds it)
           --ci github|gitlab  write the CI file: pull requests probe --changed auto, nightly runs probe every claim
           --ci-evidence github|gitlab   write .testguard/fetch-ci-evidence.sh, an ON-DEMAND helper that downloads CI's evidence artifact and briefs from it; the session-start hook stays offline
           agent layer (skill, SessionStart hook, AGENTS.md section) → git root; project layer (.gitignore lines) → [dir]
           the hook prefers a local install, then a testguard already on PATH, then nothing; it never reaches the network. exit 1 if a written file is gitignored
           --mcp             print the MCP server config for Claude Code, Cursor and Codex (printed, never written: a harness config is yours)
clean      --dry-run  list what would be removed and remove nothing  --scratch-dir <dir>  --json
           removes what interrupted runs left under the scratch root: scratch trees whose owner process is gone (same host, pid not
           running), stale worker-slot and worktree locks, and this repository's stale git worktree registrations; reports how much.
           A live owner's tree, another host's and a young tree with no owner record are never touched. probe, sweep, replay and admit
           do the same, bounded to a few seconds, before they start. exit 0 (2 when an entry could not be removed)
every command except mcp accepts --json (mcp speaks JSON-RPC on stdio and refuses it); probe/baseline emit the status document plus their own result
claims     --json
           --cost            what the last probe spent, per claim and per defender file, read back from the recorded run durations. Names the files more than one claim pays for, which is where a slow gate comes from
           --since <ref>     report every claim and fault that existed at <ref> and does not now; a claim entry in testguard.ignore.json (with a reason) excuses one. exit 1 on any unexcused removal
baseline   --evidence <path>  --out <path>  --allow-provisional (freeze unconfirmed evidence; normally refused)
           --restamp          move head to the commit of a later CLEAN probe that reproduced the same fingerprints
                              (a baseline frozen from a snapshot points at the parent of the commit that carries its tests)
brief      --evidence <path>  --baseline <path>  --max <n>  --text (print only; safe for hooks)  --markdown (print only, as a merge-request note)

exit codes: 0 nothing new to prove · 1 unproven claims (or claim drift, or unclaimed changes) · 2 precondition failed · 3 usage
`;

/** The commands that run a project's tests, and so create scratch worktrees and runner files. */
const SCRATCH_COMMANDS = new Set(['probe', 'sweep', 'replay', 'admit', 'clean']);
/** The commands whose probe runs may stop at their first failing test (#259); `--no-bail` is refused elsewhere. */
export const BAIL_COMMANDS = Object.freeze(['probe', 'admit', 'sweep']);
/** The commands that may serve vitest runs from a long-lived process (#260); `--warm-runner` is refused elsewhere. */
export const WARM_COMMANDS = BAIL_COMMANDS;
/** The ones that also remove what interrupted runs left behind before they start (#311); `clean` does it as its job. */
const CLEANS_ON_START = new Set(['probe', 'sweep', 'replay', 'admit']);

const COMMANDS = { mcp: mcpCommand, replay: replayCommand, probe: probeCommand, claims: claimsCommand, baseline: baselineCommand, brief: briefCommand, scaffold: scaffoldCommand, status: statusCommand, init: initCommand, gate: gateCommand, admit: admitCommand, sweep: sweepCommand, concerns: concernsCommand, clean: cleanCommand };

/** Derive command help from the same option descriptions as the overview. */
export function commandUsage(command) {
  const lines = USAGE.split('\n');
  const overview = lines.find((line) => line.startsWith(`  testguard ${command} `)) ?? `  testguard ${command}`;
  const sections = [];
  let selected = false;
  for (const line of lines) {
    const heading = /^([a-z]+)(?:\s|$)/.exec(line)?.[1];
    if (heading && Object.hasOwn(COMMANDS, heading)) selected = heading === command;
    else if (line.startsWith('every command ') || line.startsWith('exit codes:')) selected = false;
    if (selected) sections.push(line);
  }
  if (command === 'concerns') sections.push('concerns   --concerns <path>  read a custom concerns file; --json prints the validated inventory');
  const examples = {
    probe: 'probe . --confirm 3', gate: 'gate . --changed origin/main',
    scaffold: 'scaffold src/example.mjs --json', replay: 'replay . --since HEAD~10..HEAD --max 3',
    admit: 'admit test/example.test.mjs --claim EXAMPLE-001', sweep: 'sweep . --changed origin/main --cap 10',
  };
  // mcp refuses --json (stdout is its protocol stream), so its help does not offer it.
  const common = command === 'mcp' ? '--help, --version' : '--json, --help, --version';
  return `${lines[0]}\n\n${overview}\n\n${sections.join('\n').trim()}\n\nCommon: ${common}\nExample: testguard ${examples[command] ?? `${command}${command === 'mcp' ? '' : ' .'}`}\n`;
}

/**
 * Under --json a refusal is one `error` document on stdout (error.schema.json),
 * whatever stopped the run, and the human message stays on stderr. A command
 * that already wrote its own document for the refusal (an undetermined
 * --changed writes the status document) is not given a second one: stdout is
 * one JSON value.
 */
export async function main(argv, io = { out: (s) => process.stdout.write(s + '\n'), err: (s) => process.stderr.write(s + '\n') }) {
  let wrote = false;
  const errLines = [];
  const seen = { json: argv.includes('--json') };
  const wrapped = { out: (s) => { wrote = true; io.out(s); }, err: (s) => { errLines.push(s); io.err(s); } };
  const code = await dispatch(argv, wrapped, seen);
  if (seen.json && (code === 2 || code === 3) && !wrote) {
    const classified = seen.error ?? { kind: code === 3 ? 'usage' : 'refused', message: errLines[0] ?? 'refused', exitCode: code };
    io.out(JSON.stringify(errorDocument(classified, { version: VERSION }), null, 2));
  }
  return code;
}

function preprocessArgv(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--typecheck') {
      const next = argv[i + 1];
      const nextIsDir = next !== undefined && !next.startsWith('-') && (() => {
        try { return existsSync(next) && statSync(next).isDirectory(); } catch { return false; }
      })();
      if (next === undefined || next.startsWith('-') || nextIsDir) {
        out.push('--typecheck=');
        continue;
      }
    }
    out.push(arg);
  }
  return out;
}

async function dispatch(argv, io, seen) {
  let parsed;
  try {
    parsed = parseArgs({
      // `--typecheck` alone means the project's own tsc; `--typecheck=<cmd>` or `--typecheck "<cmd>"` names one.
      args: preprocessArgv(argv),
      allowPositionals: true,
      tokens: true,
      options: {
        claims: { type: 'string' },
        into: { type: 'string', multiple: true },
        'from-document': { type: 'string', multiple: true },
        'from-fix': { type: 'string', multiple: true },
        confirm: { type: 'string', default: '3' },
        budget: { type: 'string', default: '120000' },
        'command-budget': { type: 'string' },
        'partial-on-budget': { type: 'boolean', default: false },
        out: { type: 'string' },
        evidence: { type: 'string' },
        baseline: { type: 'string' },
        'calibration-out': { type: 'string' },
        severity: { type: 'string', default: 'low' },
        max: { type: 'string', default: '20' },
        ref: { type: 'string' },
        'ignore-dirty': { type: 'boolean', default: false },
        workers: { type: 'string', default: '1' },
        'fault-workers': { type: 'string' },
        serial: { type: 'boolean', default: false },
        claim: { type: 'string', multiple: true },
        'require-origin': { type: 'string', multiple: true },
        'require-assertion-kill': { type: 'boolean', default: false },
        fault: { type: 'string' },
        'include-dirty': { type: 'boolean', default: false },
        changed: { type: 'string' },
        'fail-on-empty-selection': { type: 'boolean', default: false },
        'when-no-base': { type: 'string' },
        since: { type: 'string' },
        exclude: { type: 'string', multiple: true },
        cap: { type: 'string' },
        'save-paths': { type: 'boolean', default: false },
        concern: { type: 'string' },
        concerns: { type: 'string' },
        strict: { type: 'boolean', default: false },
        explain: { type: 'boolean', default: false },
        ignore: { type: 'string' },
        'allow-provisional': { type: 'boolean', default: false },
        restamp: { type: 'boolean', default: false },
        force: { type: 'boolean', default: false },
        mcp: { type: 'boolean', default: false },
        'ci-evidence': { type: 'string' },
        ci: { type: 'string' },
        upgrade: { type: 'boolean', default: false },
        pin: { type: 'boolean', default: false },
        'activate-hook': { type: 'boolean', default: false },
        here: { type: 'boolean', default: false },
        verbose: { type: 'boolean', default: false },
        'runner-cmd': { type: 'string' },
        'report-format': { type: 'string' },
        'test-glob': { type: 'string', multiple: true },
        typecheck: { type: 'string' },
        python: { type: 'string' },
        runner: { type: 'string', default: 'auto' },
        'node-modules': { type: 'string' },
        'scratch-dir': { type: 'string' },
        'dry-run': { type: 'boolean', default: false },
        'in-place': { type: 'boolean', default: false },
        'no-escalate': { type: 'boolean', default: false },
        'no-bail': { type: 'boolean', default: false },
        'warm-runner': { type: 'boolean', default: false },
        'no-warm-runner': { type: 'boolean', default: false },
        'whole-suite-escalation': { type: 'boolean', default: false },
        'no-reuse': { type: 'boolean', default: false },
        'no-config': { type: 'boolean', default: false },
        'allow-empty': { type: 'boolean', default: false },
        quiet: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        text: { type: 'boolean', default: false },
        markdown: { type: 'boolean', default: false },
        cost: { type: 'boolean', default: false },
        'check-anchors': { type: 'boolean', default: false },
        annotate: { type: 'boolean', default: false },
        apply: { type: 'boolean', default: false },
        progress: { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', short: 'v', default: false },
      },
    });
  } catch (e) {
    // One line and where to read more, never the whole help (#293 review):
    // a hook that passes a flag an older binary lacks must say so legibly.
    io.err(e.message);
    io.err("Run 'testguard --help' for usage.");
    return 3;
  }
  const { values, positionals } = parsed;
  seen.json = values.json && positionals[0] !== 'mcp'; // mcp's stdout is its protocol stream
  if (values.version) {
    io.out(VERSION);
    return 0;
  }
  const [command, dirArg] = positionals;
  if (!command) {
    io.out(USAGE + "\nRun 'testguard <command> --help' for that command's options.");
    return values.help ? 0 : 3;
  }
  const handler = COMMANDS[command];
  if (!handler) {
    io.err(`unknown command: ${command}`);
    io.err("Run 'testguard --help' for usage.");
    return 3;
  }
  if (values.help) {
    io.out(commandUsage(command));
    return 0;
  }
  // replay once took --baseline as the calibration output path, undocumented,
  // sharing probe's flag for "the baseline to gate against". Refused rather
  // than ignored: a silently dropped path would write the calibration where
  // the caller did not ask.
  if (command === 'replay' && values.baseline !== undefined) {
    io.err('replay has no --baseline: a baseline gates probe findings, and replay never gates. To choose where the calibration is written, use --calibration-out <path>.');
    return 3;
  }
  if (values['calibration-out'] !== undefined && command !== 'replay') {
    io.err('--calibration-out is only valid on replay');
    return 3;
  }
  if (values['partial-on-budget'] && command !== 'probe') {
    io.err('--partial-on-budget is only valid on probe: sweep, replay and admit still refuse to publish when the command budget runs out');
    return 3;
  }
  if (values['scratch-dir'] !== undefined && !SCRATCH_COMMANDS.has(command)) {
    io.err('--scratch-dir is only valid on probe, sweep, replay and admit: the commands that run tests');
    return 3;
  }
  if (values['no-bail'] && !BAIL_COMMANDS.includes(command)) {
    io.err(`--no-bail is only valid on ${BAIL_COMMANDS.join(', ')}: the commands that apply faults`);
    return 3;
  }
  if (values['whole-suite-escalation'] && !BAIL_COMMANDS.includes(command)) {
    io.err(`--whole-suite-escalation is only valid on ${BAIL_COMMANDS.join(', ')}: the commands that apply faults`);
    return 3;
  }
  if ((values['warm-runner'] || values['no-warm-runner']) && !WARM_COMMANDS.includes(command)) {
    io.err(`${values['warm-runner'] ? '--warm-runner' : '--no-warm-runner'} is only valid on ${WARM_COMMANDS.join(', ')}: the commands that apply faults`);
    return 3;
  }
  if (values['warm-runner'] && values['no-warm-runner']) {
    io.err('pass either --warm-runner or --no-warm-runner, not both');
    return 3;
  }
  if (values['dry-run'] && command !== 'clean') {
    io.err('--dry-run is only valid on clean');
    return 3;
  }
  if (values.typecheck !== undefined && !(command === 'probe' || (command === 'claims' && values['check-anchors']))) {
    io.err('--typecheck is only valid on probe and on claims --check-anchors');
    return 3;
  }
  if (values['no-config'] && !CONFIG_COMMANDS.includes(command)) {
    io.err(`--no-config is only valid on ${CONFIG_COMMANDS.join(', ')}: the commands that read testguard.config.json`);
    return 3;
  }
  if ((values.annotate || values.apply) && command !== 'claims') {
    io.err('--annotate and --apply are only valid on claims');
    return 3;
  }
  try { originPolicyRequest(values, command); assertionPolicyRequest(values, command); }
  catch (e) { io.err(e.message); return 3; }
  const suppliedOptions = parsed.tokens.filter((token) => token.kind === 'option').map((token) => token.name);
  try { intentInputRequest({ command, values, suppliedOptions, files: positionals.slice(1) }); }
  catch (e) { io.err(e.message); return 3; }
  try { draftAppendRequest({ command, values, suppliedOptions, files: positionals.slice(1) }); }
  catch (e) { io.err(e.message); return 3; }
  if (![...RUNNER_NAMES, 'auto'].includes(values.runner)) {
    io.err(`--runner must be one of ${RUNNER_NAMES.join(', ')} or auto`);
    return 3;
  }
  if (!['critical', 'high', 'medium', 'low'].includes(values.severity)) {
    io.err('--severity must be one of critical, high, medium, low');
    return 3;
  }
  try {
    // Before anything is measured or written: --out names a file, never a directory (#320).
    assertOutputFlags(command, values);
    const projectDir = command === 'scaffold' || command === 'admit' ? resolve('.') : resolve(dirArg ?? '.');
    // Checked before the handler writes anything: a scratch directory that cannot be used refuses the run.
    const scratchBase = SCRATCH_COMMANDS.has(command) ? resolveScratchDir(values['scratch-dir']) : undefined;
    // testguard.config.json (#301): the project's defaults, under every flag
    // typed and every environment variable set. Read before the handler, so
    // each command sees one set of options however they were given.
    const { values: commandValues, projectConfig } = command === 'admit'
      ? { values, projectConfig: undefined }
      : projectOptions({ command, projectDir, values, suppliedOptions, env: process.env });
    return await withScratchBase(scratchBase, () => {
      if (CLEANS_ON_START.has(command)) {
        let root;
        try { root = repoRoot(projectDir); } catch { root = undefined; }
        // Straight to stderr under --json: the error document of a refusal is built from what the command printed, and must name the refusal, not this note.
        const say = commandValues.json ? (line) => process.stderr.write(`${line}\n`) : io.err;
        const report = cleanOnStart({ base: scratchRoot(), repoRoot: root, warn: say });
        if (report?.removed.length && !commandValues.quiet) say(`cleaned ${report.removed.length} leftover scratch ${report.removed.length === 1 ? 'entry' : 'entries'} from interrupted runs${report.capped ? ' (more remain; testguard clean removes the rest)' : ''}`);
      }
      return handler({ projectDir, file: dirArg, files: positionals.slice(1), values: commandValues, rawValues: values, suppliedOptions, version: VERSION, projectConfig }, io);
    });
  } catch (e) {
    seen.error = e;
    if (e instanceof UsageError) {
      io.err(e.message);
      return 3;
    }
    if (e instanceof ClaimsError || e instanceof PreconditionError || e instanceof GitError || e instanceof InventoryError || e instanceof SpecDocError) {
      io.err(`error: ${e.message}`);
      return 2;
    }
    // Anything else is a defect in testguard, not a finding about the project.
    // A bare Node trace reads as "your repository broke the tool" and gives the
    // operator nothing to do, so name it as ours in the first line. The trace
    // still goes out: it is the only part of this that makes a report
    // actionable, and swallowing it would trade one unusable output for another.
    io.err(`error: this is a bug in testguard ${VERSION}, not a problem with your project.`);
    io.err(`Please report it at ${ISSUES} with the command you ran and the trace below.`);
    io.err(e?.stack ?? String(e));
    return 2;
  }
}
