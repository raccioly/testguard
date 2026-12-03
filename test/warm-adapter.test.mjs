// @req FR-10
// #260: the vitest adapter's side of the warm runner, against a fake session
// that spawns nothing: the words a warm process is started with are the words
// a fresh run is started with, a run it cannot vouch for is never returned,
// and the sidecar reporter writes once per run, not once per process.
import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { argvFor, run, runWords, warmFor } from '../src/probe/runners/vitest.mjs';
import { runnerArgv } from '../src/probe/runners/shared.mjs';
import Reporter from '../src/probe/runners/vitest/kinds-reporter.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const dirs = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const project = () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-warm-adapter-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'package.json'), '{"name":"p","private":true,"type":"module"}\n');
  mkdirSync(join(dir, 'src'));
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir');
  return dir;
};

const REPORT = (failed) => ({
  numTotalTests: 2, numPassedTests: 2 - failed, numFailedTests: failed, success: failed === 0,
  testResults: [{ name: '/p/test/a.test.mjs', status: failed ? 'failed' : 'passed', assertionResults: [
    { title: 'one', fullName: 'one', ancestorTitles: [], status: 'passed' },
    { title: 'two', fullName: 'two', ancestorTitles: [], status: failed ? 'failed' : 'passed', failureMessages: failed ? ['AssertionError: nope'] : [], failureDetails: failed ? [{ name: 'AssertionError', operator: 'toBe' }] : [] },
  ] }],
});

/** A session that answers from `script` and records every request. */
const fakeSession = (script) => {
  const calls = [];
  return {
    calls,
    configFiles: [],
    async run({ words, budgetMs, request }) {
      calls.push({ words, budgetMs, request });
      const answer = await script({ words, request });
      if (answer.report) writeFileSync(request.outputFile, typeof answer.report === 'string' ? answer.report : JSON.stringify(answer.report));
      return answer.reply ?? { ok: true, durationMs: 7 };
    },
    async reset() { calls.reset = (calls.reset ?? 0) + 1; },
  };
};
const base = (dir, session, extra = {}) => ({ projectDir: dir, files: ['test/a.test.mjs'], budgetMs: 5000, serial: true, workers: 1, warm: { session, target: { file: 'src/f.mjs', sha256: 'abc' } }, ...extra });

describe('one source of options for a fresh run and a warm run', () => {
  it('the fresh command line is the runner binary and the words, nothing more', () => {
    const dir = project();
    for (const options of [{}, { serial: true }, { workers: 3 }, { project: 'ui', bail: true }, { serial: false, workers: 2, project: 'x*', bail: true }]) {
      expect(argvFor(dir, ['a.test.mjs'], '/o.json', options)).toEqual([...runnerArgv(dir, 'vitest', 'vitest'), ...runWords(['a.test.mjs'], '/o.json', options)]);
    }
  });
  it('the words a warm process is started with are those of a run with no files, whose key is its worker policy', async () => {
    const dir = project();
    const session = fakeSession(() => ({ report: REPORT(0) }));
    await run(base(dir, session, { serial: true, workers: 4 }));
    await run(base(dir, session, { serial: false, workers: 4 }));
    const [serial, parallel] = session.calls.map((call) => call.words);
    expect(serial).toEqual(['vitest', ...runWords([], 'testguard-warm-report.json', { serial: true, workers: 4 })]);
    expect(parallel).toEqual(['vitest', ...runWords([], 'testguard-warm-report.json', { serial: false, workers: 4 })]);
    expect(serial).not.toEqual(parallel);
    expect(serial).toContain('--maxWorkers=1');
    expect(parallel).toContain('--maxWorkers=4');
    for (const words of [serial, parallel]) expect(words.some((word) => word.startsWith('--project') || word.startsWith('--bail'))).toBe(false);
  });
});

describe('a run served by the session', () => {
  it('is read by the same parser as a fresh run, and says it was served warm', async () => {
    const dir = project();
    const session = fakeSession(() => ({ report: REPORT(1) }));
    const result = await run(base(dir, session));
    expect(result.warm).toBe(true);
    expect(result.run).toMatchObject({ outcome: 'fail', tests: { total: 2, passed: 1, failed: 1 }, assertionFailures: 1, exceptionFailures: 0 });
    expect(result.failedTests).toEqual(['/p/test/a.test.mjs::two']);
  });
  it('is asked for the files, the project by its own name, bail, the target and a private scope', async () => {
    const dir = project();
    const session = fakeSession(() => ({ report: REPORT(0) }));
    await run(base(dir, session, { bail: true, files: ['test/a.test.mjs'], projects: { 'test/a.test.mjs': ['ui'] } }));
    const { request, budgetMs } = session.calls[0];
    expect(budgetMs).toBe(5000);
    expect(request).toMatchObject({ files: ['test/a.test.mjs'], project: 'ui', bail: true });
    expect(request.expect).toEqual({ file: join(dir, 'src/f.mjs'), sha256: 'abc' });
    expect(request.outputFile).toMatch(/testguard-run-/);
    expect(request.kindsFile).toMatch(/testguard-vitest-kinds-/);
    expect(request.env).toEqual({});
  });
  it('merges the groups of a project selection and is warm when any group was', async () => {
    const dir = project();
    const session = fakeSession(() => ({ report: REPORT(0) }));
    const result = await run(base(dir, session, { files: ['test/a.test.mjs', 'test/b.test.mjs'], projects: { 'test/a.test.mjs': ['one'], 'test/b.test.mjs': ['two'] } }));
    expect(session.calls.map((call) => call.request.project)).toEqual(['one', 'two']);
    expect(result.warm).toBe(true);
    expect(result.run.tests.total).toBe(4);
  });
  it('gives the first project group the whole budget however slow the clock is, and the next groups what is left', async () => {
    const dir = project();
    const session = fakeSession(() => ({ report: REPORT(0) }));
    let now = 1_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => { now += 7; return now; });
    try {
      await run(base(dir, session, { files: ['test/a.test.mjs', 'test/b.test.mjs'], projects: { 'test/a.test.mjs': ['one'], 'test/b.test.mjs': ['two'] } }));
    } finally { clock.mockRestore(); }
    expect(session.calls.map((call) => call.budgetMs)[0]).toBe(5000);
    expect(session.calls[1].budgetMs).toBeLessThan(5000);
    expect(session.calls[1].budgetMs).toBeGreaterThan(0);
  });
  it('removes the report and the sidecar it asked for', async () => {
    const dir = project();
    const session = fakeSession(() => ({ report: REPORT(0) }));
    await run(base(dir, session));
    const { outputFile, kindsFile } = session.calls[0].request;
    expect(() => readFileSync(outputFile)).toThrow();
    expect(() => readFileSync(kindsFile)).toThrow();
  });
});

describe('a run the session cannot vouch for is not returned', () => {
  const failing = (reply) => async (dir = project()) => { const session = fakeSession(() => ({ reply })); return { result: await run(base(dir, session)), session }; };
  it('a refusal says why, and nothing else', async () => {
    const { result } = await failing({ ok: false, reason: 'stale-module', detail: '/p/src/f.mjs' })();
    expect(result).toEqual({ warmFailed: 'stale-module' });
  });
  it('a rule (a fault in the configuration) says so, so that it is not counted as a failure', async () => {
    const { result } = await failing({ ok: false, reason: 'config-target', gated: true })();
    expect(result).toEqual({ warmFailed: 'config-target', warmGated: true });
  });
  it('a teardown that could not be confirmed is carried', async () => {
    const { result } = await failing({ ok: false, reason: 'timeout', unconfirmed: true })();
    expect(result).toEqual({ warmFailed: 'timeout', warmUnconfirmed: true });
  });
  it('a report that cannot be read, a load error and a test timeout are refused and end the process', async () => {
    const dir = project();
    const unreadable = fakeSession(() => ({ report: '{not json' }));
    expect(await run(base(dir, unreadable))).toEqual({ warmFailed: 'unreadable-report' });
    const loadError = fakeSession(() => ({ report: { ...REPORT(0), numTotalTests: 0, numPassedTests: 0, testResults: [{ name: '/p/test/a.test.mjs', status: 'failed', message: 'SyntaxError', assertionResults: [] }] } }));
    expect(await run(base(dir, loadError))).toEqual({ warmFailed: 'load-error' });
    const timedOut = fakeSession(() => ({ report: { ...REPORT(1), testResults: [{ name: '/p/test/a.test.mjs', status: 'failed', assertionResults: [{ title: 'two', fullName: 'two', ancestorTitles: [], status: 'failed', failureMessages: ['Error: Test timed out in 5000ms.'], failureDetails: [{ name: 'Error' }] }] }] } }));
    expect(await run(base(dir, timedOut))).toEqual({ warmFailed: 'test-timeout' });
    expect([unreadable.calls.reset, loadError.calls.reset, timedOut.calls.reset]).toEqual([1, 1, 1]);
  });
  it('one group the session refused sends back the whole run, never a part of it', async () => {
    const dir = project();
    let n = 0;
    const session = fakeSession(() => (++n === 2 ? { reply: { ok: false, reason: 'died' } } : { report: REPORT(0) }));
    const result = await run(base(dir, session, { files: ['test/a.test.mjs', 'test/b.test.mjs'], projects: { 'test/a.test.mjs': ['one'], 'test/b.test.mjs': ['two'] } }));
    expect(result).toEqual({ warmFailed: 'died' });
  });
});

describe('which runs the adapter leaves to a fresh process', () => {
  it('a custom command, a vitest before 3 and no session', () => {
    const dir = project();
    const session = fakeSession(() => ({}));
    expect(warmFor({ projectDir: dir, warm: { session } })).toBe(true);
    expect(warmFor({ projectDir: dir, warm: { session }, commandTemplate: ['npm', 'test'] })).toBe(false);
    expect(warmFor({ projectDir: dir })).toBe(false);
    expect(warmFor({ projectDir: dir, warm: {} })).toBe(false);
    const old = mkdtempSync(join(tmpdir(), 'tg-warm-old-'));
    dirs.push(old);
    mkdirSync(join(old, 'node_modules/vitest'), { recursive: true });
    writeFileSync(join(old, 'package.json'), '{"name":"old"}\n');
    writeFileSync(join(old, 'node_modules/vitest/package.json'), '{"name":"vitest","version":"2.1.9","bin":{"vitest":"vitest.mjs"}}\n');
    expect(warmFor({ projectDir: old, warm: { session } })).toBe(false);
  });
  it('a fault in the vitest or vite configuration, or in a file the configuration imported', () => {
    const dir = project();
    const session = fakeSession(() => ({}));
    expect(warmFor({ projectDir: dir, warm: { session, target: { file: 'vitest.config.ts' } } })).toBe(false);
    expect(warmFor({ projectDir: dir, warm: { session, target: { file: 'vite.config.mjs' } } })).toBe(false);
    session.configFiles = [join(dir, 'src', 'helper.ts')];
    writeFileSync(join(dir, 'src', 'helper.ts'), 'export {};\n');
    expect(warmFor({ projectDir: dir, warm: { session, target: { file: 'src/helper.ts' } } })).toBe(false);
    expect(warmFor({ projectDir: dir, warm: { session, target: { file: 'src/f.mjs' } } })).toBe(true);
  });
});

describe('the sidecar reporter of a long-lived vitest', () => {
  const module = (id, errors) => ({ moduleId: id, state: () => 'failed', errors: () => [], children: { allTests: () => [{ name: 't', type: 'test', parent: { type: 'module' }, result: () => ({ state: 'failed', errors }) }] } });
  it('writes the sidecar of every run, not only the first', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tg-kinds-'));
    dirs.push(dir);
    const file = join(dir, 'kinds.json');
    process.env.TESTGUARD_VITEST_KINDS = file;
    try {
      const reporter = new Reporter();
      reporter.onTestRunStart();
      reporter.onTestRunEnd([module('/a.mjs', [{ name: 'AssertionError' }])]);
      expect(JSON.parse(readFileSync(file, 'utf8')).tests).toEqual([{ file: '/a.mjs', path: ['t'], kind: 'assertion' }]);
      rmSync(file);
      reporter.onTestRunEnd([module('/a.mjs', [{ name: 'AssertionError' }])]);
      expect(() => readFileSync(file)).toThrow(); // one write per run start
      reporter.onTestRunStart();
      reporter.onTestRunEnd([module('/b.mjs', [{ name: 'TypeError' }])]);
      expect(JSON.parse(readFileSync(file, 'utf8')).tests).toEqual([{ file: '/b.mjs', path: ['t'], kind: 'exception' }]);
    } finally { delete process.env.TESTGUARD_VITEST_KINDS; }
  });
});
