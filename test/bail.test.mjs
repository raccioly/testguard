// @req FR-10
// #259: a probe run (fault applied) stops at its first failing test. These are
// the pure halves: each runner's command line and the conditions it bails
// under, the `bailed` mark, the partial-report rules, the re-run rule for the
// assertion policy, `--no-bail` and the reuse key. Nothing here spawns a test
// runner; bail-run.acceptance.test.mjs runs a fixture both ways.
import { describe, it, expect } from 'vitest';
import * as vitestRunner from '../src/probe/runners/vitest.mjs';
import * as jestRunner from '../src/probe/runners/jest.mjs';
import * as playwrightRunner from '../src/probe/runners/playwright.mjs';
import { environment as pythonEnvironment, bailsFor as pythonBailsFor } from '../src/probe/runners/python.mjs';
import { parseReport, markBailed, mergeRuns } from '../src/probe/runners/shared.mjs';
import { needsUnbailedRerun, isBailedWeakKill } from '../src/probe/kill-kind.mjs';
import { killersFromRuns } from '../src/probe/attribution.mjs';
import { reusableRun, carryRefusal, sameBail, bailsProbeRuns } from '../src/probe/probe.mjs';
import { main, BAIL_COMMANDS } from '../src/cli.mjs';

const capture = () => { const lines = { out: [], err: [] }; return { lines, io: { out: (s) => lines.out.push(s), err: (s) => lines.err.push(s) } }; };

describe('each runner asks for its own fail-fast option, and only when told to', () => {
  it('vitest: --bail=1 only on a bailed run', () => {
    expect(vitestRunner.argvFor('/p', ['a.test.js'], '/o.json', { bail: true })).toContain('--bail=1');
    expect(vitestRunner.argvFor('/p', ['a.test.js'], '/o.json', {}).some((a) => a.startsWith('--bail'))).toBe(false);
  });

  it('vitest: bails on 3 and later, never before, never on an unknown version, never under a custom command', () => {
    expect(vitestRunner.bailsFor({ bail: true }, '5.1.2')).toBe(true);
    expect(vitestRunner.bailsFor({ bail: true }, '3.0.0')).toBe(true);
    expect(vitestRunner.bailsFor({ bail: true }, '2.1.9')).toBe(false);
    expect(vitestRunner.bailsFor({ bail: true }, undefined)).toBe(false);
    expect(vitestRunner.bailsFor({ bail: false }, '5.1.2')).toBe(false);
    expect(vitestRunner.bailsFor({ bail: true, commandTemplate: 'x {files}' }, '5.1.2')).toBe(false);
  });

  it('jest: --bail with the injected report reporter in place of --json --outputFile', () => {
    const bailed = jestRunner.argvFor('/p', ['a.test.js'], '/o.json', { bail: true });
    expect(bailed).toContain('--bail');
    expect(bailed).toContain(`--reporters=${jestRunner.REPORT_REPORTER}`);
    expect(bailed).not.toContain('--json');
    const full = jestRunner.argvFor('/p', ['a.test.js'], '/o.json', {});
    expect(full).not.toContain('--bail');
    expect(full).toContain('--json');
    expect(full).toContain('--outputFile=/o.json');
    expect(jestRunner.bailsFor({ bail: true })).toBe(true);
    expect(jestRunner.bailsFor({ bail: true, commandTemplate: 'x' })).toBe(false);
    expect(jestRunner.bailsFor({})).toBe(false);
  });

  it('playwright: --max-failures=1, and only with one worker', () => {
    expect(playwrightRunner.argvFor('/p', ['a.spec.js'], { bail: true })).toContain('--max-failures=1');
    expect(playwrightRunner.argvFor('/p', ['a.spec.js'], {}).some((a) => a.startsWith('--max-failures'))).toBe(false);
    expect(playwrightRunner.bailsFor({ bail: true, workers: 1 })).toBe(true);
    expect(playwrightRunner.bailsFor({ bail: true, serial: true, workers: 4 })).toBe(true);
    expect(playwrightRunner.bailsFor({ bail: true, workers: 2 })).toBe(false);
    expect(playwrightRunner.bailsFor({ bail: true, workers: 1, commandTemplate: 'x' })).toBe(false);
  });

  it('python: the plugin and the unittest runner stop on TESTGUARD_BAIL, set only on a bailed run', () => {
    expect(pythonEnvironment(['m.py'], { bail: true }).TESTGUARD_BAIL).toBe('1');
    expect(pythonEnvironment(['m.py'], {}).TESTGUARD_BAIL).toBeUndefined();
    expect(pythonBailsFor({ bail: true })).toBe(true);
    expect(pythonBailsFor({ bail: true, commandTemplate: 'x {files} {out}' })).toBe(false);
    expect(pythonBailsFor({})).toBe(false);
  });
});

describe('the jest report reporter writes what jest --json writes', () => {
  const load = async () => (await import(jestRunner.REPORT_REPORTER)).default;
  const results = (over = {}) => ({
    numTotalTests: 2, numPassedTests: 1, numFailedTests: 1, numPendingTests: 0, numRuntimeErrorTestSuites: 0,
    testResults: [{ testFilePath: '/p/a.test.js', numFailingTests: 1, numPendingTests: 0, failureMessage: 'boom', testResults: [
      { ancestorTitles: [], duration: 1, failureDetails: [{}], failureMessages: ['boom'], fullName: 'a', status: 'failed', title: 'a' },
      { ancestorTitles: [], duration: 1, failureDetails: [], failureMessages: [], fullName: 'b', status: 'passed', title: 'b' },
    ] }],
    ...over,
  });
  const write = async (over) => {
    const { mkdtempSync, readFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const out = join(mkdtempSync(join(tmpdir(), 'tg-jest-report-')), 'r.json');
    const Reporter = await load();
    const before = process.env.TESTGUARD_JEST_REPORT;
    process.env.TESTGUARD_JEST_REPORT = out;
    try { new Reporter().onRunComplete(new Set(), results(over)); } finally {
      if (before === undefined) delete process.env.TESTGUARD_JEST_REPORT; else process.env.TESTGUARD_JEST_REPORT = before;
    }
    return JSON.parse(readFileSync(out, 'utf8'));
  };

  it('derives success itself: jest sets it only after the reporters ran', async () => {
    expect((await write()).success).toBe(false);
    expect((await write({ numFailedTests: 0, numPassedTests: 2 })).success).toBe(true);
    expect((await write({ numFailedTests: 0, numRuntimeErrorTestSuites: 1 })).success).toBe(false);
    expect((await write({ numFailedTests: 0, snapshot: { failure: true } })).success).toBe(false);
  });

  it('maps suites the way formatTestResult does, so the shared parser reads them', async () => {
    const report = await write();
    expect(report.testResults[0]).toMatchObject({ name: '/p/a.test.js', status: 'failed', message: 'boom' });
    expect(report.testResults[0].assertionResults.map((a) => a.status)).toEqual(['failed', 'passed']);
    const parsed = parseReport(report, 10);
    expect(parsed.run.outcome).toBe('fail');
    expect(parsed.failedTests).toEqual(['/p/a.test.js::a']);
    const execError = await write({ testResults: [{ testFilePath: '/p/b.test.js', testExecError: { message: 'cannot load' }, failureMessage: 'cannot load', testResults: [] }] });
    expect(execError.testResults[0]).toMatchObject({ status: 'failed', message: 'cannot load' });
    expect(parseReport(execError, 1).run.outcome).toBe('error');
  });
});

describe('a bailed vitest report: a file never started is not a load failure, and only on a bailed run', () => {
  const report = {
    numTotalTests: 1, numPassedTests: 0, numFailedTests: 1, success: false,
    testResults: [
      { name: '/p/a.test.js', status: 'failed', message: '', assertionResults: [{ title: 'x', fullName: 'x', ancestorTitles: [], status: 'failed', failureMessages: ['AssertionError: no'] }] },
      { name: '/p/b.test.js', status: 'failed', message: '', assertionResults: [] },
    ],
  };
  const kinds = { version: 1, tests: [{ file: '/p/a.test.js', path: ['x'], kind: 'assertion' }], notStarted: ['/p/b.test.js'] };

  it('the never-started file is ignored on a bailed run', () => {
    const r = parseReport(report, 5, kinds, { bailed: true });
    expect(r.run.outcome).toBe('fail');
    expect(r.failedTests).toEqual(['/p/a.test.js::x']);
  });

  it('the same report from a run that did not bail is a load failure', () => {
    expect(parseReport(report, 5, kinds).run.outcome).toBe('error');
  });

  it('without the sidecar list, a bailed run stays a load failure (pessimistic)', () => {
    expect(parseReport(report, 5, { version: 1, tests: kinds.tests }, { bailed: true }).run.outcome).toBe('error');
  });

  it('a listed file that carries a message did fail to load', () => {
    const loud = { ...report, testResults: [report.testResults[0], { ...report.testResults[1], message: 'SyntaxError: x' }] };
    expect(parseReport(loud, 5, kinds, { bailed: true }).run.outcome).toBe('error');
  });
});

describe('the vitest kinds reporter lists the files a bailed run never started', () => {
  const module = (moduleId, state, errors = [], tests = []) => ({ moduleId, state: () => state, errors: () => errors, children: { allTests: () => tests } });
  it('queued, pending and skipped files with no error of their own; never a file that ran or failed to load', async () => {
    const { mkdtempSync, readFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const out = join(mkdtempSync(join(tmpdir(), 'tg-kinds-')), 'k.json');
    const { default: Reporter } = await import(vitestRunner.KINDS_REPORTER);
    const before = process.env.TESTGUARD_VITEST_KINDS;
    process.env.TESTGUARD_VITEST_KINDS = out;
    try {
      new Reporter().onTestRunEnd([
        module('/p/ran.test.js', 'failed'),
        module('/p/queued.test.js', 'queued'),
        module('/p/pending.test.js', 'pending'),
        module('/p/skipped.test.js', 'skipped'),
        module('/p/broken.test.js', 'failed', [{ message: 'SyntaxError' }]),
        module('/p/queued-with-error.test.js', 'queued', [{ message: 'x' }]),
        module('/p/passed.test.js', 'passed'),
      ]);
    } finally {
      if (before === undefined) delete process.env.TESTGUARD_VITEST_KINDS; else process.env.TESTGUARD_VITEST_KINDS = before;
    }
    expect(JSON.parse(readFileSync(out, 'utf8')).notStarted).toEqual(['/p/queued.test.js', '/p/pending.test.js', '/p/skipped.test.js']);
  });
});

describe('the bailed mark', () => {
  it('markBailed marks a bailed run whatever it ended as, and leaves the others alone', () => {
    expect(markBailed({ run: { outcome: 'timeout' } }, true).run.bailed).toBe(true);
    expect(markBailed({ run: { outcome: 'fail' } }, false).run.bailed).toBeUndefined();
  });

  it('mergeRuns: one bailed part makes the merged run bailed', () => {
    const part = (bailed) => ({ run: { outcome: 'pass', tests: { total: 1, passed: 1, failed: 0 }, assertionFailures: 0, exceptionFailures: 0, durationMs: 1, ...(bailed ? { bailed: true } : {}) }, timeouts: 0, failedTests: [] });
    expect(mergeRuns([part(false), part(true)]).run.bailed).toBe(true);
    expect(mergeRuns([part(false), part(false)]).run.bailed).toBeUndefined();
  });

  it('attribution with a partial list: the killers are the tests that failed before the stop', () => {
    const runs = [{ failedTests: ['test/a.test.js::x'], bailed: true }, { failedTests: ['test/a.test.js::x'], bailed: true }];
    expect(killersFromRuns(runs)).toEqual(['test/a.test.js']);
  });
});

describe('the assertion policy: a bailed exception-only kill is measured again without bail', () => {
  const kill = (assertionFailures, exceptionFailures, extra = {}) => ({ outcome: 'fail', assertionFailures, exceptionFailures, timeouts: 0, ...extra });

  it('re-runs only an exception-only kill that had a bailed run, after all N runs', () => {
    expect(needsUnbailedRerun([kill(0, 1, { bailed: true }), kill(0, 1, { bailed: true })], 2)).toBe(true);
    // Not yet N runs: the loop is still measuring.
    expect(needsUnbailedRerun([kill(0, 1, { bailed: true })], 2)).toBe(false);
    // An assertion (or mixed) kill on a subset is one on the full set too.
    expect(needsUnbailedRerun([kill(1, 0, { bailed: true }), kill(1, 0, { bailed: true })], 2)).toBe(false);
    expect(needsUnbailedRerun([kill(1, 0, { bailed: true }), kill(0, 1, { bailed: true })], 2)).toBe(false);
    // Already complete runs: nothing hidden.
    expect(needsUnbailedRerun([kill(0, 1), kill(0, 1)], 2)).toBe(false);
    // Not a kill on every run: the verdict is not killed, nothing to re-run.
    expect(needsUnbailedRerun([kill(0, 1, { bailed: true }), { outcome: 'pass', assertionFailures: 0, exceptionFailures: 0, timeouts: 0, bailed: true }], 2)).toBe(false);
    expect(needsUnbailedRerun([kill(0, 1, { bailed: true, timeouts: 1 }), kill(0, 1, { bailed: true })], 2)).toBe(false);
    expect(needsUnbailedRerun([], 0)).toBe(false);
  });

  it('a prior bailed weak kill is never reused under the policy', () => {
    const record = (killKind, bailed) => ({ verdict: 'killed', detail: { killKind, probeRuns: [{ outcome: 'fail', ...(bailed ? { bailed: true } : {}) }] } });
    expect(isBailedWeakKill(record('exception-only', true))).toBe(true);
    expect(isBailedWeakKill(record('exception-only', false))).toBe(false);
    expect(isBailedWeakKill(record('assertion', true))).toBe(false);
    expect(isBailedWeakKill({ verdict: 'survived', detail: { probeRuns: [{ bailed: true }] } })).toBe(false);
    expect(isBailedWeakKill(undefined)).toBe(false);
  });
});

describe('the choice is in the run block and in the reuse key', () => {
  const runner = { name: 'vitest', version: '5.1.2', source: 'project' };
  const instrument = { toolVersion: '1.2.3', digest: 'a'.repeat(64) };
  const policy = (bail) => ({ confirmRuns: 3, workers: 1, serial: true, runner, instrument, bail });
  const previous = (bail) => ({ tool: { name: 'testguard', version: '1.2.3' }, run: { confirmRuns: 3, workers: 1, serial: true, runner, instrument, ...(bail ? { bail: true } : {}) } });

  it('probe runs bail by default, not with --no-bail, never under a custom command', () => {
    expect(bailsProbeRuns({})).toBe(true);
    expect(bailsProbeRuns({ bail: false })).toBe(false);
    expect(bailsProbeRuns({ bail: true, runnerCommand: 'x {files}' })).toBe(false);
  });

  it('evidence is reused only under the same choice, and the refusal says why', () => {
    expect(sameBail({ bail: true }, true)).toBe(true);
    expect(sameBail({}, false)).toBe(true);
    expect(sameBail({}, true)).toBe(false);
    for (const [was, now] of [[true, true], [false, false], [true, false], [false, true]]) {
      expect(reusableRun(previous(was), policy(now))).toBe(was === now);
      // The two halves of the reuse rule agree (a refusal exactly when not reusable).
      expect(carryRefusal(previous(was), policy(now)) === undefined).toBe(was === now);
    }
    expect(carryRefusal(previous(true), policy(false))).toMatch(/--no-bail/);
    expect(carryRefusal(previous(false), policy(true))).toMatch(/stops at the first failing test/);
  });
});

describe('--no-bail on the command line', () => {
  it('is accepted by the commands that apply faults and refused by the others', async () => {
    expect(BAIL_COMMANDS).toEqual(['probe', 'admit', 'sweep']);
    const c = capture();
    expect(await main(['status', '.', '--no-bail'], c.io)).toBe(3);
    expect(c.lines.err.join('\n')).toMatch(/--no-bail is only valid on probe, admit, sweep/);
  });
});
