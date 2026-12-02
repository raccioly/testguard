import { existsSync, readFileSync, rmSync } from 'node:fs';
import { scratchRoot } from '../../scratch-dir.mjs';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { JS_EXTENSIONS, runProcess, listTestFiles, firstInformativeLine, runnerArgv, markBailed } from './shared.mjs';
import { createDiscoveryManifest, DiscoveryError, hashDiscoveryConfigs, normalizeDiscoveredFiles, runDiscoveryReportProcess } from './discovery.mjs';
import { globToRegExp } from '../../util/glob.mjs';

/**
 * Playwright runner. Selected **per file**, not per project: a defender that
 * lives under Playwright's `testDir` runs here, everything else runs under
 * the project runner (vitest/jest). One claim may list both kinds. Selected
 * for the whole project only with `--runner playwright`.
 *
 * Report protocol: `--reporter=json` with the JSON written to a file we name
 * (PLAYWRIGHT_JSON_OUTPUT_FILE; the older PLAYWRIGHT_JSON_OUTPUT_NAME is set
 * too), never parsed from stdout. Playwright's test statuses map onto the
 * spec's testRun as follows, and the mapping is the point of the adapter:
 *
 *   expected            → passed
 *   unexpected/failed   → failed, counts toward assertionFailures or
 *                         exceptionFailures (either can kill; see kinds-reporter.cjs)
 *   unexpected/timedOut → failed, counts toward timeouts (never a kill)
 *   flaky               → failed on an attempt and passed on retry: the run
 *                         is NOT green. Counted as failed with neither an
 *                         assertion failure nor a timeout, so a green-looking
 *                         exit code becomes FLAKY-DEFENDER through the
 *                         ordinary N-run rules, exactly as GATE-SEMANTICS says.
 *   skipped             → neither passed nor failed
 */

export const name = 'playwright';
export const extensions = JS_EXTENSIONS;

const CONFIG_FILES = ['playwright.config.ts', 'playwright.config.mts', 'playwright.config.js', 'playwright.config.mjs', 'playwright.config.cjs'];
const SPEC_GLOBS = ['**/*.spec.js', '**/*.spec.mjs', '**/*.spec.cjs', '**/*.spec.ts', '**/*.spec.mts', '**/*.spec.tsx', '**/*.spec.jsx',
  '**/*.test.js', '**/*.test.mjs', '**/*.test.cjs', '**/*.test.ts', '**/*.test.mts', '**/*.test.tsx', '**/*.test.jsx'];

const configCache = new Map();

/**
 * The project's Playwright config, read as text (it may be TypeScript, so it
 * is never imported): `{ path, testDir }` or null when there is none.
 * `testDir` defaults to the config's own directory, as Playwright does.
 */
export function loadConfig(projectDir) {
  if (configCache.has(projectDir)) return configCache.get(projectDir);
  let out = null;
  for (const f of CONFIG_FILES) {
    const path = join(projectDir, f);
    if (!existsSync(path)) continue;
    const text = readFileSync(path, 'utf8');
    const m = /\btestDir\s*:\s*(['"`])([^'"`]+)\1/.exec(text);
    const testDir = relative(projectDir, resolve(projectDir, m ? m[2] : '.')).split(sep).join('/') || '.';
    out = { path: f, testDir };
    break;
  }
  configCache.set(projectDir, out);
  return out;
}

/** Clear the config cache (tests create and delete projects at the same paths). */
export const resetConfigCache = () => configCache.clear();

export const testGlobs = SPEC_GLOBS;
const SPEC_RES = SPEC_GLOBS.map(globToRegExp);

/** Does this test file belong to Playwright: is there a config, and does the file live under its testDir? */
export function owns(projectDir, file) {
  const cfg = loadConfig(projectDir);
  if (!cfg) return false;
  if (!SPEC_RES.some((re) => re.test(file))) return false;
  return cfg.testDir === '.' ? true : file.startsWith(cfg.testDir + '/');
}

/**
 * Resolvable = a config exists AND `@playwright/test` resolves from the
 * project. Deliberately not `npx --no-install playwright --version`: the npx
 * cache and a Python `playwright` on PATH both answer that from a project
 * that has no Playwright at all, and `playwright test` would then run
 * against nothing. The package `playwright test` needs is the precondition.
 */
export async function check({ projectDir }) {
  const cfg = loadConfig(projectDir);
  if (!cfg) return { ok: false, message: 'no playwright.config.* in the project' };
  try {
    const pkg = JSON.parse(readFileSync(createRequire(join(projectDir, 'noop.js')).resolve('@playwright/test/package.json'), 'utf8'));
    return { ok: true, version: pkg.version };
  } catch {
    return { ok: false, message: '@playwright/test is not installed in the project (npm i -D @playwright/test)' };
  }
}

export const tests = (projectDir) => listTestFiles(projectDir, SPEC_GLOBS).filter((f) => owns(projectDir, f));
const DISCOVERY_CONFIG_FILES = ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'].map((ext) => `playwright.config.${ext}`);

/** Ask Playwright itself to load config/projects and list without executing. */
export const discoveryArgvFor = (projectDir) => [...runnerArgv(projectDir, '@playwright/test', 'playwright'), 'test', '--list', '--reporter=json'];

export function parseDiscoveryReport(report) {
  if (report == null || typeof report !== 'object' || Array.isArray(report) || !Array.isArray(report.suites)) {
    throw new DiscoveryError('Playwright discovery report must contain a suites array');
  }
  if (report.errors !== undefined && !Array.isArray(report.errors)) {
    throw new DiscoveryError('Playwright discovery report errors must be an array');
  }
  if (Array.isArray(report.errors) && report.errors.length > 0) {
    const message = report.errors.map((error) => error?.message ?? String(error)).find(Boolean);
    throw new DiscoveryError(`Playwright discovery failed${message ? `: ${firstInformativeLine(message)}` : ''}`);
  }
  const files = [];
  const walk = (suite) => {
    if (typeof suite?.file === 'string' && suite.file.length > 0) files.push(suite.file);
    for (const spec of suite?.specs ?? []) {
      if (typeof spec?.file === 'string' && spec.file.length > 0) files.push(spec.file);
    }
    for (const child of suite?.suites ?? []) walk(child);
  };
  for (const suite of report.suites) walk(suite);
  return files;
}

export async function discoverTests({ projectDir, version, timeoutMs, maxOutputBytes } = {}) {
  const before = hashDiscoveryConfigs(projectDir, DISCOVERY_CONFIG_FILES);
  const { report } = await runDiscoveryReportProcess({
    projectDir,
    argv: discoveryArgvFor(projectDir),
    timeoutMs,
    maxOutputBytes,
    env: { PLAYWRIGHT_JSON_OUTPUT_FILE: '{out}', PLAYWRIGHT_JSON_OUTPUT_NAME: '{out}' },
  });
  const configFiles = hashDiscoveryConfigs(projectDir, DISCOVERY_CONFIG_FILES);
  if (JSON.stringify(configFiles) !== JSON.stringify(before)) throw new DiscoveryError('Playwright discovery config changed while tests were being listed');
  const cfg = loadConfig(projectDir);
  const reported = parseDiscoveryReport(report).map((file) => {
    if (isAbsolute(file)) return file;
    const fromRoot = resolve(projectDir, file);
    const fromTestDir = resolve(projectDir, cfg?.testDir ?? '.', file);
    const rootExists = existsSync(fromRoot);
    const testDirExists = existsSync(fromTestDir);
    if (rootExists && testDirExists && fromRoot !== fromTestDir) {
      throw new DiscoveryError(`Playwright discovery path is ambiguous between the project and testDir: ${file}`);
    }
    if (testDirExists) return fromTestDir;
    return file;
  });
  const files = normalizeDiscoveredFiles(projectDir, reported);
  return createDiscoveryManifest({ runner: name, version, files, configFiles });
}

/**
 * Playwright's JSON report → the spec's testRun. Pure; exported for the
 * sample-driven tests. `durationMs` is the wall clock measured by the runner.
 */
export function parseReport(report, durationMs, kinds) {
  const entries = Array.isArray(kinds?.tests) ? kinds.tests : [];
  const kindOf = (file, spec, t) => {
    const hit = entries.filter((e) => e.title === spec.title && e.line === spec.line && e.column === spec.column
      && (e.project ?? '') === (t.projectName ?? '') && typeof e.file === 'string' && file && (e.file === file || e.file.endsWith(`/${String(file).replace(/\\/g, '/')}`)));
    if (hit.length === 0) return 'unreported';
    return hit.every((e) => e.kind === 'assertion') ? 'assertion' : 'exception';
  };
  const tests = [];
  const walk = (suite) => {
    for (const spec of suite.specs ?? []) {
      for (const t of spec.tests ?? []) {
        const results = t.results ?? [];
        const last = results[results.length - 1];
        tests.push({ id: `${suite.file ?? spec.file ?? ''}::${spec.title}`, kind: kindOf(spec.file ?? suite.file, spec, t), status: t.status, finalResult: last?.status, error: results.find((r) => r.error)?.error?.message });
      }
    }
    for (const s of suite.suites ?? []) walk(s);
  };
  for (const s of report.suites ?? []) walk(s);

  const expected = tests.filter((t) => t.status === 'expected').length;
  const unexpected = tests.filter((t) => t.status === 'unexpected');
  const flaky = tests.filter((t) => t.status === 'flaky').length;
  const timeouts = unexpected.filter((t) => t.finalResult === 'timedOut' || t.finalResult === 'interrupted').length;
  // A failed test is exactly one of: a timeout, an assertion, an exception.
  const settled = unexpected.filter((t) => !(t.finalResult === 'timedOut' || t.finalResult === 'interrupted'));
  const assertionFailures = settled.filter((t) => t.kind === 'assertion').length;
  const exceptionFailures = settled.length - assertionFailures;
  const kindNotReported = settled.filter((t) => t.kind === 'unreported').length;
  const failedTests = [...unexpected, ...tests.filter((t) => t.status === 'flaky')].map((t) => t.id);
  const total = tests.length;
  const summary = { total, passed: expected, failed: unexpected.length + flaky };

  const globalErrors = report.errors ?? [];
  let outcome;
  if (total === 0) outcome = 'error';
  else if (unexpected.length > 0 || flaky > 0) outcome = 'fail';
  // Every test passed but the run itself reported errors (global setup or teardown, webServer, reporter):
  // the run is not green, and the runner said why (#291).
  else if (globalErrors.length > 0) outcome = 'error';
  else outcome = 'pass';
  const loadMessage = outcome === 'error'
    ? (globalErrors.length ? (firstInformativeLine(globalErrors.map((e) => e.message ?? '').join('\n')) || `playwright reported ${globalErrors.length} error(s) with no message`) : 'playwright found no tests')
    : undefined;
  return { run: { outcome, tests: summary, assertionFailures, exceptionFailures, ...(kindNotReported ? { kindNotReported } : {}), durationMs }, timeouts, loadMessage, failedTests, flaky };
}

/** The injected reporter that records each failed test's structured error identity; see its header. */
export const KINDS_REPORTER = join(dirname(fileURLToPath(import.meta.url)), 'playwright', 'kinds-reporter.cjs');

export async function run(opts) {
  const sidecar = join(scratchRoot(), `testguard-playwright-kinds-${randomBytes(6).toString('hex')}.json`);
  const env = { PLAYWRIGHT_JSON_OUTPUT_FILE: '{out}', PLAYWRIGHT_JSON_OUTPUT_NAME: '{out}', TESTGUARD_PLAYWRIGHT_KINDS: sidecar };
  const readKinds = () => {
    try { return existsSync(sidecar) ? JSON.parse(readFileSync(sidecar, 'utf8')) : undefined; } catch { return undefined; }
  };
  const bail = bailsFor(opts);
  try {
    return markBailed(await runProcess({ ...opts, env, parse: (report, durationMs) => parseReport(report, durationMs, readKinds()), argv: (files) => argvFor(opts.projectDir, files, { ...opts, bail }) }), bail);
  } finally { rmSync(sidecar, { force: true }); }
}

/**
 * The negative control's edit: content this runner's loader cannot possibly
 * parse. Used to prove the defenders actually execute a file before a
 * `survived` verdict about it is allowed to stand. An unterminated group is
 * a syntax error at every JavaScript/TypeScript parser, whatever the file
 * contained before.
 */
export const fatalEdit = () => '/* testguard negative control: this file must not parse */\n(\n';

/** Run the project-pinned CLI directly, avoiding an npm subprocess per confirmation. */
export const argvFor = (projectDir, files, { serial = false, workers = 1, bail = false } = {}) =>
  [...runnerArgv(projectDir, '@playwright/test', 'playwright'), 'test', `--reporter=${KINDS_REPORTER.includes(',') ? 'json' : `json,${KINDS_REPORTER}`}`, `--workers=${serial ? 1 : workers}`, ...(bail ? ['--max-failures=1'] : []), ...files];

/**
 * #259: may this probe run stop at its first failing test? Playwright counts a
 * test as failed only once its retries are spent, so a flaky test never stops
 * it. With more than one worker, the tests still running when it stops end as
 * `interrupted`, which this parser counts as timeouts, so only a one-worker run
 * stops early. Never under a custom command.
 */
export const bailsFor = (opts = {}) => opts.bail === true && !opts.commandTemplate && (opts.serial === true || (opts.workers ?? 1) === 1);

/** The first port the config's `webServer` names as a literal (`port: 3000`, or a `url` with a port); null when it is computed. */
export function webServerPort(configText) {
  const at = configText.search(/\bwebServer\b/);
  if (at < 0) return undefined;
  const block = configText.slice(at);
  const m = /\bport\s*:\s*(\d{2,5})\b/.exec(block) ?? /\burl\s*:\s*(['"`])https?:\/\/[^/'"`:]+:(\d{2,5})/.exec(block);
  return m ? Number(m[m.length - 1]) : null;
}

const listening = (port) => new Promise((done) => {
  const socket = connect({ port, host: '127.0.0.1' });
  const end = (up) => { socket.destroy(); done(up); };
  socket.setTimeout(500, () => end(false));
  socket.once('connect', () => end(true));
  socket.once('error', () => end(false));
});

/**
 * Why defenders that run under Playwright may never have reached the subject
 * (the negative control stayed green): a `webServer` the run did not start.
 * A server that is still listening on the config's literal port AFTER the run
 * was not started by it (Playwright stops its own), so the specs talked to
 * a server from another tree. Only said when the config declares a `webServer`
 * and a defender is Playwright's; otherwise undefined.
 */
export async function foreignServerNote(projectDir, defenders) {
  const cfg = loadConfig(projectDir);
  if (!cfg || !defenders.some((file) => owns(projectDir, file))) return undefined;
  const port = webServerPort(readFileSync(join(projectDir, cfg.path), 'utf8'));
  if (port === undefined) return undefined;
  const advice = 'Derive the port from TESTGUARD_WORKER and never reuse an existing server under probe (docs/reference/languages-and-runners.md).';
  if (port && await listening(port)) {
    return `a server is still listening on port ${port} after the run, so this config's webServer reused one started from another tree (reuseExistingServer): the specs ran against it, not against the probed source. ${advice}`;
  }
  return `the specs stayed green with the subject broken and this config declares a webServer: it may have reused a server started from another tree (reuseExistingServer). ${advice}`;
}
