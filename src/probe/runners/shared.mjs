import { spawn, spawnSync } from 'node:child_process';
import { workerEnv } from '../worker-env.mjs';
import { registerChild, assertNotCancelled } from './lifecycle.mjs';
import { readBoundedJsonFile } from './discovery.mjs';
import { readJunitReport } from './junit.mjs';
import { processRows, terminateProcessTree, TIMEOUT_CLEANUP_WARNING, KILL, descendantPids } from './process-tree.mjs';
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { childScope, scratchRoot } from '../../scratch-dir.mjs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { matchGlobs } from '../../util/glob.mjs';

export const TEST_GLOBS = ['**/*.test.js', '**/*.test.mjs', '**/*.test.cjs', '**/*.test.ts', '**/*.test.mts', '**/*.test.tsx', '**/*.test.jsx',
  '**/*.spec.js', '**/*.spec.mjs', '**/*.spec.cjs', '**/*.spec.ts', '**/*.spec.mts', '**/*.spec.tsx', '**/*.spec.jsx'];
/** The source extensions the JavaScript and TypeScript adapters make probeable: the `extensions` each declares. */
export const JS_EXTENSIONS = Object.freeze(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx']);
export const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';

/** Node's own advisory warnings about the probed project's configuration; never about the fault. */
export const NODE_NOISE = /MODULE_TYPELESS_PACKAGE_JSON|ExperimentalWarning|--trace-warnings|Reparsing as ES module|To eliminate this warning/;

/** How long a run may take to end after its budget fires. Internal: not a flag, not a verdict input. */
export const BUDGET_GRACE_MS = 5000;

export { processRows, terminateProcessTree, TIMEOUT_CLEANUP_WARNING };

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const isLive = (row) => !row.stat.startsWith('Z');

/**
 * After the kill: is every process we know of gone? Sweeps again, with the
 * table re-read each round, until nothing live remains or `deadline` passes.
 * Zombies are dead (`kill(pid, 0)` would call them alive). Returns how many
 * known processes were still alive at the end, and whether the table could
 * never be read (then nothing could be enumerated or confirmed).
 */
export async function confirmTreeDead(child, signaled, { deadline, list = processRows } = {}) {
  if (!child.pid) return { alive: 0, unlisted: false };
  if (process.platform === 'win32') return { alive: signaled?.listed === false ? 1 : 0, unlisted: signaled?.listed === false };
  const known = new Set([child.pid, ...signaled.pids]);
  let listedOnce = signaled.listed;
  let alive = 0;
  for (;;) {
    const remaining = deadline - Date.now();
    const rows = list({ timeoutMs: Math.max(200, Math.min(3000, remaining)) });
    if (rows === null) {
      alive = [...known].filter((pid) => pid !== child.pid && (() => { try { process.kill(pid, 0); return true; } catch { return false; } })()).length;
    } else {
      listedOnce = true;
      // Whatever the table shows as a descendant of, or in the group of, a known process is one too.
      for (const pid of descendantPids(rows, child.pid)) known.add(pid);
      for (const row of rows) { if (known.has(row.pgid) && row.pgid !== process.pid) known.add(row.pid); }
      const live = rows.filter((row) => known.has(row.pid) && isLive(row));
      alive = live.length;
      for (const row of live) { try { process.kill(row.pid, KILL); } catch {} }
      if (known.has(child.pid)) { try { process.kill(-child.pid, KILL); } catch {} }
    }
    if ((rows !== null && alive === 0) || Date.now() >= deadline) return { alive, unlisted: !listedOnce };
    await sleep(40);
  }
}

/**
 * A bounded kill for a child whose caller waits on `close`: SIGKILL the tree,
 * and when something that survives (or reparented) still holds the output
 * pipes after `graceMs`, destroy them so `close` fires and the caller moves on.
 */
export function terminateAtBudget(child, graceMs = BUDGET_GRACE_MS) {
  terminateProcessTree(child, { listMs: Math.floor(graceMs / 2) });
  const giveUp = setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); }, graceMs);
  giveUp.unref?.();
  child.once('close', () => clearTimeout(giveUp));
}

/**
 * Split a runner command template into argv. Supports double and single
 * quotes; `{files}` expands to the test files (one argv entry each) and
 * `{out}` to the JSON report path. Everything else is passed through.
 */
export function splitCommandWords(template, flag = '--runner-cmd') {
  const words = [];
  let cur = '';
  let quote = null;
  let has = false;
  for (const ch of template) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || cur) words.push(cur);
      cur = '';
      has = false;
    } else {
      cur += ch;
    }
  }
  if (has || cur) words.push(cur);
  if (quote) throw new RangeError(`unterminated quote in ${flag}`);
  return words;
}

/**
 * Node reads `--test-reporter=tools/x.mjs` as a package name, not a path, so a reporter given as a bare
 * relative path makes the defenders fail to load (#320). A hint for that, or `undefined`: only a value that
 * is not already a path, URL or builtin (`.`/`/`-led, `file:`, `node:`) AND names a file under the project
 * directory, so a real package (`spec`, `tap`) is never second-guessed. Pure but for two stats.
 */
export function bareReporterHint(runnerCommand, projectDir) {
  if (!runnerCommand) return undefined;
  let words;
  try { words = splitCommandWords(runnerCommand); } catch { return undefined; }
  const values = [];
  words.forEach((word, i) => {
    if (word.startsWith('--test-reporter=')) values.push(word.slice('--test-reporter='.length));
    else if (word === '--test-reporter' && i + 1 < words.length) values.push(words[i + 1]);
  });
  const hints = [];
  for (const value of new Set(values)) {
    if (!value || /^(?:\.|\/|file:|node:|[A-Za-z]:[\\/])/.test(value)) continue;
    let isFile = false;
    try { isFile = statSync(resolve(projectDir, value)).isFile(); } catch { /* not a file here: a package name */ }
    if (isFile) hints.push(`Node reads \`${value}\` as a package name; write \`./${value}\`.`);
  }
  return hints.length ? hints.join(' ') : undefined;
}

export function parseCommandTemplate(template) {
  const words = splitCommandWords(template);
  if (!words.includes('{files}') || !words.some((w) => w.includes('{out}'))) throw new RangeError('--runner-cmd must contain {files} (as its own word) and {out}');
  return words;
}

export const expandCommand = (words, files, outFile) => words.flatMap((w) => (w === '{files}' ? files : [w.replaceAll('{out}', outFile)]));

const resolvedRunners = new Map(); // `${projectDir}\0${pkg}` → { argv, version, source }

/**
 * Where does the runner come from? The PROJECT first: the runner package
 * resolved from `projectDir` (its version, its `bin` script run with this
 * node). Only when no package resolves, an executable on PATH — a global
 * runner is a legitimate setup for some monorepos, and the evidence says so
 * (`source: "path"`). Never `npx`: the npx cache and a same-named executable
 * (a Python `playwright` shim, say) both answer `npx --no-install <bin>
 * --version` from a project that has no such runner at all (#41).
 */
export function resolveRunner({ projectDir, pkg, bin }) {
  const key = `${projectDir}\0${pkg}`;
  if (resolvedRunners.has(key)) return resolvedRunners.get(key);
  let result = null;
  try {
    const req = createRequire(join(projectDir, 'noop.js'));
    const pkgJsonPath = req.resolve(`${pkg}/package.json`);
    const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
    const binField = typeof pkgJson.bin === 'string' ? pkgJson.bin : pkgJson.bin?.[bin];
    if (binField) result = { argv: [process.execPath, join(dirname(pkgJsonPath), binField)], version: pkgJson.version, source: 'project' };
  } catch {}
  resolvedRunners.set(key, result);
  return result;
}

/** Forget cached resolutions (tests create and delete projects at the same paths). */
export const resetRunnerCache = () => resolvedRunners.clear();

/** The argv prefix that runs `pkg`'s `bin` for this project: the resolved local script, else the PATH executable. */
export function runnerArgv(projectDir, pkg, bin) {
  return resolveRunner({ projectDir, pkg, bin })?.argv ?? [bin];
}

/**
 * Can the runner be resolved at all from this directory? Run before any
 * verdict is attempted: an unresolvable runner is a precondition failure,
 * never a statement about the tests. Project package first; PATH second;
 * npx never.
 */
export function checkRunner({ projectDir, pkg, bin, budgetMs = 60_000, env = process.env }) {
  const local = resolveRunner({ projectDir, pkg, bin });
  if (local) return Promise.resolve({ ok: true, version: local.version, source: 'project' });
  return new Promise((resolve) => {
    let child;
    try {
      const isWinCmd = process.platform === 'win32';
      child = spawn(isWinCmd ? `${bin}.cmd` : bin, ['--version'], {
        cwd: projectDir,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: !isWinCmd,
        ...(isWinCmd ? { shell: true } : {}),
        env: { ...env, CI: '1' },
      });
    } catch (e) {
      return resolve({ ok: false, message: e.message });
    }
    registerChild(child, () => terminateProcessTree(child));
    let out = '';
    let err = '';
    child.on('error', () => resolve({ ok: false, message: `${pkg} is not installed in the project and \`${bin}\` is not on PATH (npm i -D ${pkg})` }));
    child.stdout.on('data', (d) => (out = (out + d).slice(-65536)));
    child.stderr.on('data', (d) => (err = (err + d).slice(-65536)));
    const timer = setTimeout(() => terminateAtBudget(child), budgetMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      const version = out.trim().replace(/^vitest\//, '').replace(/^Version\s+/i, '').split('\n').pop();
      resolve(code === 0 && version
        ? { ok: true, version, source: 'path' }
        : { ok: false, message: `${pkg} is not installed in the project; \`${bin}\` on PATH answered: ${(err || out).trim().split('\n').filter(Boolean).slice(-1)[0] ?? `exit ${code}`}` });
    });
  });
}

/** @deprecated name kept for older callers; resolves the project package first, never npx. */
export const checkBinary = ({ bin, ...rest }) => checkRunner({ ...rest, pkg: bin, bin });

/** Defender globs → existing files. Empty result is the `nocover` signal. */
export const resolveDefenders = (projectDir, globs, inventory) => matchGlobs(projectDir, globs ?? [], inventory);

export const listTestFiles = (projectDir, globs = TEST_GLOBS, inventory) => matchGlobs(projectDir, globs, inventory);

/**
 * Turn vitest's JSON report into a spec `testRun`.
 *
 * `assertionFailures` + `exceptionFailures` count test-level failures that are
 * neither timeouts nor load failures — the test body ran and rejected the
 * behaviour — split by structured error identity. Only those can kill a fault. A suite that fails to load, or a test that times out, is
 * not evidence that the suite defends the claim.
 */
export function firstInformativeLine(message) {
  const lines = message.split('\n').map((l) => l.replace(/\x1b\[[0-9;]*m/g, '').trim()).filter(Boolean);
  return lines.find((l) => /error|syntax|unexpected|expected .+ but found|cannot find|failed to parse|transform failed/i.test(l) && !/^●/.test(l)) ?? lines[0] ?? '';
}

/**
 * Is this serialized error an assertion, judged by structured identity and
 * never by message wording? `code === 'ERR_ASSERTION'`, `name ===
 * 'AssertionError'`, a string `operator` (node:assert, chai) or a jest
 * `matcherResult` all say so. One more shape is read, and it is a quirk, not
 * a contract: jest-circus rewrites the message of a node:assert error and then
 * serializes only that own, enumerable `message`, dropping `name`, `code` and
 * `operator`, while an ordinary Error serializes as `{}`. A plain object
 * thrown as `{ message }` has the same shape, so a lone `message` is an
 * assertion only when the runner's own error HEADER (the first line of the
 * matching `failureMessages` entry, never a stack frame or quoted text) says
 * so: it names the `AssertionError` class, or is jest's own assertion header,
 * `assert.<fn>(` or `expect(`. Anything else, including no detail at all, is
 * an exception.
 */
const ASSERTION_HEADER = /^(?:AssertionError\b|(?:Error: )?(?:assert|expect)\b[\w.]*\()/;
const headerOf = (message) => String(message ?? '').replace(/\x1b\[[0-9;]*m/g, '').trimStart().split('\n')[0].trimEnd();
export function isAssertionDetail(detail, message) {
  if (detail == null || typeof detail !== 'object') return false;
  if (detail.code === 'ERR_ASSERTION' || detail.name === 'AssertionError') return true;
  if (typeof detail.operator === 'string') return true;
  if (detail.matcherResult != null && typeof detail.matcherResult === 'object') return true;
  const keys = Object.keys(detail);
  return keys.length === 1 && keys[0] === 'message' && typeof detail.message === 'string' && ASSERTION_HEADER.test(headerOf(message));
}

/** A failed test is an assertion when any of its errors is one. Absent details are an exception: the pessimistic side. */
export const failureKind = (details, messages = []) => (Array.isArray(details) && details.some((d, i) => isAssertionDetail(d, messages?.[i])) ? 'assertion' : 'exception');

function isRunnerTimeout(test) {
  if (test.failureType === 'testTimeoutFailure') return true;
  const details = test.failureDetails ?? [];
  if (details.some((error) => error?.failureType === 'testTimeoutFailure')) return true;
  return (test.failureMessages ?? []).some((message, index) => {
    const error = details[index];
    // Assertion text may quote a timeout header verbatim. Inspect only the
    // error header, never stack frames, source excerpts, or expected values.
    if (error?.name === 'AssertionError' || error?.code === 'ERR_ASSERTION' || error?.operator !== undefined) return false;
    const header = String(message).replace(/\x1b\[[0-9;]*m/g, '').trimStart().split('\n')[0].trimEnd();
    return /^(?:(?:Error|TestTimeoutError|HookTimeoutError):\s*)?(?:thrown:\s*")?(?:Exceeded timeout of \d+(?:\.\d+)?\s*ms for a (?:test|hook)\b|(?:Test|Hook) timed out in \d+(?:\.\d+)?ms\b|test timed out after \d+(?:\.\d+)?ms\b)/i.test(header)
      || /^(?:(?:Error|AroundHookSetupError|AroundHookTeardownError):\s*)?The (?:setup|teardown) phase of "around(?:Each|All)" hook timed out after \d+(?:\.\d+)?ms\b/.test(header);
  });
}

/**
 * `kinds` is the optional sidecar of a runner whose JSON report carries no
 * structured error identity (vitest): `{ tests: [{ file, path, kind }] }`.
 * Keyed by file and title path; a key shared by several failed tests counts as
 * an assertion only when every one of them is.
 */
function sidecarKinds(kinds) {
  const byKey = new Map();
  for (const t of kinds?.tests ?? []) {
    if (typeof t?.file !== 'string' || !Array.isArray(t.path)) continue;
    const key = JSON.stringify([t.file, t.path]);
    byKey.set(key, byKey.get(key) === 'exception' || t.kind !== 'assertion' ? 'exception' : 'assertion');
  }
  return byKey;
}

export function parseReport(report, durationMs, kinds, { bailed = false } = {}) {
  // A report that parsed as JSON but carries no `testResults` is not a suite
  // that ran zero tests — it is a report of a shape this parser does not
  // understand, which is what `--runner-cmd` pointed at a non-jest reporter
  // produces. The verdict is already safe (a non-green baseline makes the
  // claim unverifiable rather than passing), but without this the user is told
  // `defenders-failed-to-load` with no reason at all.
  const unknownShape = report == null || typeof report !== 'object' || !Array.isArray(report.testResults);
  const files = unknownShape ? [] : report.testResults;
  // #259: a run that stopped at its first failure leaves the files it never
  // started in the report as failed, with no test and no message. Only the
  // sidecar (vitest's own module state) can tell such a file from one that did
  // not load, and only on a bailed run is it asked: without it, a load failure.
  const notStarted = new Set(bailed && Array.isArray(kinds?.notStarted) ? kinds.notStarted : []);
  const didNotLoad = (f) => f.status === 'failed' && (f.assertionResults?.length ?? 0) === 0 && !(notStarted.has(f.name) && !f.message);
  const loadFailed = files.some(didNotLoad);
  const sidecar = sidecarKinds(kinds);
  const results = files.flatMap((f) => (f.assertionResults ?? []).map((t) => ({ ...t, id: `${f.name}::${t.fullName ?? t.title ?? ''}`, sidecarKind: sidecar.get(JSON.stringify([f.name, [...(t.ancestorTitles ?? []), t.title]])) }))).filter((t) => t.status === 'failed');
  const timeouts = results.filter(isRunnerTimeout).length;
  const failedTests = results.map((t) => t.id);
  // Every failed test is exactly one of: a timeout, an assertion, an exception.
  const settled = results.filter((t) => !isRunnerTimeout(t));
  const kindOf = (t) => (t.failureDetails !== undefined ? failureKind(t.failureDetails, t.failureMessages) : t.sidecarKind);
  const assertionFailures = settled.filter((t) => kindOf(t) === 'assertion').length;
  const exceptionFailures = settled.length - assertionFailures;
  // An exception because the runner said so, or only because it reported nothing to read?
  const kindNotReported = settled.filter((t) => t.failureDetails === undefined && t.sidecarKind === undefined).length;
  const tests = unknownShape
    ? { total: 0, passed: 0, failed: 0 }
    : { total: report.numTotalTests ?? 0, passed: report.numPassedTests ?? 0, failed: report.numFailedTests ?? 0 };

  let outcome;
  if (unknownShape || loadFailed || tests.total === 0) outcome = 'error';
  else if (report.success) outcome = 'pass';
  else outcome = 'fail';

  const byFile = !unknownShape && files.length ? files.map((f) => {
    const assertions = f.assertionResults ?? [];
    const failedAssertions = assertions.filter((t) => t.status === 'failed');
    const passedCount = assertions.filter((t) => t.status === 'passed').length;
    const totalCount = assertions.length;
    const fileTimeouts = failedAssertions.filter(isRunnerTimeout).length;
    const fileSettled = failedAssertions.filter((t) => !isRunnerTimeout(t));
    const fileAsserts = fileSettled.filter((t) => {
      const sidecarKind = sidecar.get(JSON.stringify([f.name, [...(t.ancestorTitles ?? []), t.title]]));
      return (t.failureDetails !== undefined ? failureKind(t.failureDetails, t.failureMessages) : sidecarKind) === 'assertion';
    }).length;
    const fileExcepts = fileSettled.length - fileAsserts;
    const fileOutcome = didNotLoad(f) || totalCount === 0 ? 'error' : f.status === 'failed' || failedAssertions.length > 0 ? 'fail' : 'pass';
    const fileDuration = Number.isFinite(f.startTime) && Number.isFinite(f.endTime) && f.endTime >= f.startTime
      ? Math.max(0, Math.round(f.endTime - f.startTime))
      : Math.max(1, Math.round(durationMs / files.length));
    return {
      file: f.name,
      outcome: fileOutcome,
      tests: { total: totalCount, passed: passedCount, failed: failedAssertions.length },
      assertionFailures: fileAsserts,
      exceptionFailures: fileExcepts,
      timeouts: fileTimeouts,
      durationMs: fileDuration,
    };
  }) : undefined;

  const run = { outcome, tests, assertionFailures, exceptionFailures, ...(kindNotReported ? { kindNotReported } : {}), durationMs };
  // jest opens a load failure with "● Test suite failed to run" and puts the
  // cause lines below; vitest puts it on the first line. Take the first line
  // that names an error, else the first non-empty one.
  // An `error` run always says why (#291): the runner's own line when it gave one, else a fixed sentence.
  const failedFile = files.find(didNotLoad);
  const loadMessage = unknownShape
    ? 'the runner produced a report with no `testResults` array: this parser reads the jest-compatible JSON report, so a --runner-cmd must emit that shape (vitest --reporter=json, jest --json)'
    : loadFailed ? (firstInformativeLine(failedFile?.message || files.find((f) => f.message)?.message || '') || `a test file failed to load and the runner gave no message: ${failedFile?.name ?? 'unknown file'}`)
      : outcome === 'error' ? 'the runner collected no tests: an empty selection, a filter or project that matched nothing, or a test file the runner does not read' : undefined;
  return { run, timeouts, loadMessage, failedTests, ...(byFile ? { byFile } : {}) };
}

/**
 * Run a test process on `files` inside `projectDir` with a hard wall-clock
 * budget and read back its jest-compatible JSON report. The budget matters
 * because a synchronous infinite loop is immune to any runner's own test
 * timeout; only killing the process ends it. `argv(files, outFile)` is the
 * runner's command line; `command` (tests) or `commandTemplate` (--runner-cmd)
 * override it.
 *
 * `collect` is for a runner whose reports are written by the build, not to
 * `{out}` (Maven and Gradle write XML under the module). When the process
 * ends on its own, it is called with `{ code, signal, exit, stdout, stderr,
 * durationMs, startedAt }` and returns the run result; a throw is an
 * unreadable report, as for any other parser. It is ignored under a
 * `commandTemplate`, where `{out}` keeps its meaning. `captureStdout` keeps
 * the last 64 KiB of stdout for it: a build prints its compile errors there.
 */
export function runProcess({ projectDir, files, budgetMs = 120_000, command, commandTemplate, argv, env = {}, parse = parseReport, reportFormat = 'jest', cleanupOnClose = false, graceMs = BUDGET_GRACE_MS, processList = processRows, collect, captureStdout = false }) {
  assertNotCancelled();
  const junit = commandTemplate !== undefined && reportFormat === 'junit';
  const outFile = join(scratchRoot(), `testguard-run-${randomBytes(6).toString('hex')}.${junit ? 'xml' : 'json'}`);
  const [cmd, ...args] = command
    ?? (commandTemplate ? expandCommand(commandTemplate, files, outFile) : argv(files, outFile));
  // A runner that names its report through the environment (Playwright) gets `{out}` substituted there too.
  const extraEnv = Object.fromEntries(Object.entries(env).map(([k, v]) => [k, String(v).replaceAll('{out}', outFile)]));
  const started = Date.now();
  const scope = childScope();

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { cwd: projectDir, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', env: { ...process.env, CI: '1', FORCE_COLOR: '0', ...scope.env, ...workerEnv(), ...extraEnv } });
    } catch (error) {
      scope.dispose();
      resolve({ run: { outcome: 'error', tests: { total: 0, passed: 0, failed: 0 }, assertionFailures: 0, exceptionFailures: 0, durationMs: Date.now() - started }, timeouts: 0, loadMessage: error.message, failedTests: [] });
      return;
    }
    child.once('close', scope.dispose);
    registerChild(child, () => terminateProcessTree(child));
    child.stdout.resume(); // Reports are read from the file; drain logs to prevent pipe backpressure.
    let stdout = '';
    if (captureStdout) child.stdout.on('data', (d) => (stdout = (stdout + d).slice(-65536)));
    let stderr = '';
    // Node prints MODULE_TYPELESS_PACKAGE_JSON (and friends) for the PROBED
    // project's config, not for anything the fault did. Keep it out of the
    // stream and out of `loadMessage`, which names the cause of a load error.
    child.stderr.on('data', (d) => (stderr = (stderr + String(d).split('\n').filter((l) => !NODE_NOISE.test(l)).join('\n')).slice(-65536)));
    child.on('error', (e) => (stderr += e.message));
    let killed = false;
    let exit = '';
    let settled = false;
    let openPipes = 2;
    for (const pipe of [child.stdout, child.stderr]) pipe.once('close', () => { openPipes--; });
    const noRun = (outcome) => ({ outcome, tests: { total: 0, passed: 0, failed: 0 }, assertionFailures: 0, exceptionFailures: 0 });
    // One exit for every path: the run is over once, its scratch is released once.
    const settle = (result) => {
      if (settled) return;
      settled = true;
      scope.dispose();
      rmSync(outFile, { force: true, recursive: true });
      // The net under every parser: an `error` run that arrived without words gets the runner's last stderr line, else its exit status.
      if (result.run.outcome === 'error' && !String(result.loadMessage ?? '').trim()) {
        result.loadMessage = stderr.trim().split('\n').filter(Boolean).slice(-1)[0] ?? `the runner reported an error without a message (exited with ${exit})`;
      }
      resolve(result);
    };
    // The budget fired. The run ended then: `durationMs` is the time to this
    // moment, never the teardown that follows. The teardown has `graceMs`
    // (from the moment the budget fired) to confirm the tree dead; after that
    // the pipes are destroyed and the run is over whatever still lives.
    const timer = setTimeout(async () => {
      killed = true;
      const durationMs = Date.now() - started;
      const deadline = Date.now() + graceMs;
      let confirmed = { alive: 0, unlisted: true };
      try {
        const signaled = terminateProcessTree(child, { list: processList, listMs: Math.floor(graceMs / 2) });
        confirmed = await confirmTreeDead(child, signaled, { deadline, list: processList });
      } catch {} // a teardown that threw confirmed nothing: reported as unlisted below
      // A tree confirmed dead closes its pipes at once; a pipe still open belongs to a process nobody could find.
      const pipeBy = Math.min(deadline, Date.now() + Math.min(500, graceMs));
      while (openPipes > 0 && Date.now() < pipeBy) await sleep(25);
      const pipeHeld = openPipes > 0;
      child.stdout.destroy();
      child.stderr.destroy();
      const unconfirmed = confirmed.alive > 0 || confirmed.unlisted || pipeHeld;
      const why = [
        confirmed.alive > 0 ? `${confirmed.alive} process${confirmed.alive === 1 ? '' : 'es'} of the run's tree still alive` : '',
        confirmed.unlisted ? 'the process table could not be read, so the run\'s descendants could not be enumerated or confirmed dead' : '',
        pipeHeld ? 'the run\'s output pipe was still held by a process TestGuard could not find' : '',
      ].filter(Boolean);
      settle({
        run: { ...noRun('timeout'), durationMs },
        timeouts: 1,
        loadMessage: `budget of ${budgetMs}ms exceeded; the run ended there and its teardown was given ${graceMs}ms${unconfirmed ? `; teardown NOT confirmed: ${why.join('; ')}` : '; every process of its tree was confirmed dead'}; ${TIMEOUT_CLEANUP_WARNING}`,
        failedTests: [],
        ...(unconfirmed ? { teardown: { unconfirmed: true, alive: confirmed.alive, unlisted: confirmed.unlisted, pipeHeld } } : {}),
      });
    }, budgetMs);

    child.on('close', (code, signal) => {
      exit = signal ? `signal ${signal}` : `code ${code}`;
      if (killed) return; // the budget path settles the run
      clearTimeout(timer);
      const durationMs = Date.now() - started;
      if (cleanupOnClose) terminateProcessTree(child);
      let result;
      if (collect && commandTemplate === undefined) {
        try {
          result = collect({ code, signal, exit, stdout, stderr, durationMs, startedAt: started });
        } catch (e) {
          result = { run: { ...noRun('error'), durationMs }, timeouts: 0, loadMessage: `unreadable report: ${e.message}`, failedTests: [] };
        }
      } else if (!existsSync(outFile)) {
        result = { run: { ...noRun('error'), durationMs }, timeouts: 0, loadMessage: stderr.trim().split('\n').filter(Boolean).slice(-1)[0] ?? `runner produced no report (exited with ${exit})`, failedTests: [] };
      } else {
        try {
          // A JUnit report (a file, or a directory of them) is turned into the
          // jest-compatible shape and read by `parseReport`, never by an adapter's own parser.
          result = junit ? parseReport(readJunitReport(outFile), durationMs) : parse(readBoundedJsonFile(outFile), durationMs);
        } catch (e) {
          result = { run: { ...noRun('error'), durationMs }, timeouts: 0, loadMessage: `unreadable report: ${e.message}`, failedTests: [] };
        }
      }
      settle(result);
    });
  });
}

/**
 * #259: a run started with the runner's fail-fast option says so, whatever it
 * ended as (a budget timeout included): its failed tests and `tests.total`
 * cover only what ran before the stop. Returns the same result object.
 */
export function markBailed(result, bail) {
  if (bail && result?.run) result.run.bailed = true;
  return result;
}

/**
 * Merge the runs of several runners into one testRun, pessimistically: any
 * load error is an error, any timeout is a timeout, any failure is a failure.
 * Counts add; failed test ids concatenate.
 */
export function mergeRuns(parts) {
  if (parts.length === 1) return parts[0];
  // Import provenance is per-target and never contradictory between runners:
  // only the Python runner reports any, and only for its own targets.
  const provenance = Object.assign({}, ...parts.map((p) => p.provenance ?? {}));
  const runs = parts.map((p) => p.run);
  const outcome = runs.some((r) => r.outcome === 'error') ? 'error' : runs.some((r) => r.outcome === 'timeout') ? 'timeout' : runs.some((r) => r.outcome === 'fail') ? 'fail' : 'pass';
  const sum = (k) => runs.reduce((n, r) => n + (r.tests[k] ?? 0), 0);
  const kindNotReported = runs.reduce((n, r) => n + (r.kindNotReported ?? 0), 0);
  return {
    // #259: one part that stopped at its first failure makes the merged list of failed tests partial too.
    run: { outcome, tests: { total: sum('total'), passed: sum('passed'), failed: sum('failed') }, assertionFailures: runs.reduce((n, r) => n + r.assertionFailures, 0), exceptionFailures: runs.reduce((n, r) => n + (r.exceptionFailures ?? 0), 0), ...(kindNotReported ? { kindNotReported } : {}), durationMs: runs.reduce((n, r) => n + r.durationMs, 0), ...(runs.some((r) => r.bailed) ? { bailed: true } : {}) },
    timeouts: parts.reduce((n, p) => n + (p.timeouts ?? 0), 0),
    loadMessage: parts.find((p) => p.run.outcome === 'error' && String(p.loadMessage ?? '').trim())?.loadMessage
      ?? (outcome === 'error' ? 'a runner reported an error without a message' : parts.find((p) => p.loadMessage)?.loadMessage),
    failedTests: parts.flatMap((p) => p.failedTests ?? []),
    provenance,
  };
}
