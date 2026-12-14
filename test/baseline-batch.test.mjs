import { describe, expect, it } from 'vitest';
import { isBatchableBaselineRunner, runScheduledProbes, sliceBatchedRun } from '../src/probe/scheduler.mjs';
import { parseReport } from '../src/probe/runners/shared.mjs';

function makeHarness({ runnerName = 'vitest', confirmRuns = 3, faultWorkers = 2, calls = [], onRun }) {
  const baselineCache = new Map();
  const unsafeWarnings = [];
  const primary = {
    iso: { mode: 'worktree', projectDir: '/repo', root: '/repo', cleanup: () => {} },
    isoReal: '/repo',
    worker: 0,
    warmOk: false,
    runDefenders: async (files, targets = [], opts) => {
      calls.push({ kind: 'primary', files: [...files], targets: [...targets], warm: Boolean(opts?.warm) });
      return onRun(files, 0, calls.length);
    },
  };
  let treeId = 0;
  const freshTree = (worker = 0) => {
    const id = ++treeId;
    return {
      iso: { mode: 'worktree', projectDir: `/repo-${id}`, root: `/repo-${id}`, cleanup: () => {} },
      isoReal: `/repo-${id}`,
      worker,
      warmOk: false,
      stateAtCreation: '',
      runDefenders: async (files, targets = [], opts) => {
        calls.push({ kind: `tree-${id}`, files: [...files], targets: [...targets], warm: Boolean(opts?.warm) });
        return onRun(files, id, calls.length);
      },
    };
  };
  const ensureBaseline = async (defenders, want, stage, { tree = primary } = {}) => {
    const key = defenders.join('\n');
    if (!baselineCache.has(key)) baselineCache.set(key, { runs: [], loadMessage: undefined, flakeFinished: false });
    const entry = baselineCache.get(key);
    const stopped = () => entry.runs.length > 0 && entry.runs[entry.runs.length - 1].outcome !== 'pass';
    while (entry.runs.length < want && !stopped()) {
      const res = await tree.runDefenders(defenders, []);
      entry.runs.push(res.run);
    }
    return entry;
  };
  const measureBaselineSet = async ({ defenders, asks }, tree) => {
    for (const ask of asks) {
      if (ask.fullAsk) await ensureBaseline(defenders, confirmRuns, ask.stage, { tree });
    }
  };
  const runner = { name: runnerName };
  const prePlanOne = async ({ claim, fault }) => ({
    args: { defenders: fault.defendedBy ?? claim.defendedBy, stage: () => {} },
    pre: { reuseAsk: false, fullAsk: true },
    common: { claim, fault, defenders: fault.defendedBy ?? claim.defendedBy },
    discoveryHashes: {},
  });
  const baselineAsks = (prePlanned) => {
    const sets = new Map();
    for (const p of prePlanned) {
      const key = p.args.defenders.join('\n');
      if (!sets.has(key)) sets.set(key, { defenders: p.args.defenders, asks: [] });
      sets.get(key).asks.push({ reuseAsk: false, fullAsk: true, stage: p.args.stage });
    }
    return [...sets.values()];
  };

  return {
    baselineCache,
    unsafeWarnings,
    run: (faults) => runScheduledProbes({
      faultWorkers,
      faults,
      scopedClaims: [],
      claims: { claims: [] },
      budgetMs: 10_000,
      confirmRuns,
      primary,
      iso: primary.iso,
      primaryState: undefined,
      freshTree,
      releaseTree: () => {},
      releaseTrees: () => {},
      releaseTreesExcept: () => {},
      endSessionOf: () => {},
      measurements: {},
      prePlanOne,
      finishPlanOne: async (p) => ({
        state: {
          ...p.args,
          ...p.common,
          confirmRuns,
          mutate: false,
          detail: { baselineRuns: baselineCache.get(p.args.defenders.join('\n'))?.runs ?? [] },
          anchor: { status: 'ok' },
        },
      }),
      planOne: async (item) => ({ record: { claim: item.claim, subject: { kind: 'fault', id: item.fault.id } } }),
      baselineAsks,
      baselineCache,
      ensureBaseline,
      measureBaselineSet,
      commandTemplate: undefined,
      warmOn: false,
      runner,
      partitionConfigured: (files) => new Map([[runner, files]]),
      onWarn: (msg) => unsafeWarnings.push(msg),
      settle: () => {},
      failed: (_, err) => ({ verdict: 'unverifiable', error: String(err) }),
      freezeBaselines: () => {},
      onStage: () => {},
    }),
  };
}

const twoFaults = [
  { claim: { id: 'C-1', statement: 'a', severity: 'high', source: { kind: 'spec', ref: 'x' }, defendedBy: ['test/a.test.mjs'] }, fault: { id: 'F1', file: 'src/a.mjs' }, firstOfClaim: true },
  { claim: { id: 'C-2', statement: 'b', severity: 'high', source: { kind: 'spec', ref: 'x' }, defendedBy: ['test/b.test.mjs'] }, fault: { id: 'F1', file: 'src/b.mjs' }, firstOfClaim: true },
];

const reportFor = (entries) => parseReport({
  success: entries.every(([, count]) => count > 0),
  numTotalTests: entries.reduce((s, [, c]) => s + c, 0),
  numPassedTests: entries.reduce((s, [, c]) => s + c, 0),
  numFailedTests: 0,
  testResults: entries.map(([name, count]) => ({
    name,
    status: 'passed',
    startTime: 10,
    endTime: 10 + count * 5,
    assertionResults: Array.from({ length: count }, (_, i) => ({ status: 'passed', title: `t${i}`, ancestorTitles: [] })),
  })),
}, 25);

describe('batched baseline soundness and per-file attribution', () => {
  it('restricts baseline batching to vitest and jest; never python, pytest, or unittest', () => {
    expect(isBatchableBaselineRunner('vitest')).toBe(true);
    expect(isBatchableBaselineRunner('jest')).toBe(true);
    for (const r of ['python', 'pytest', 'unittest', 'playwright', 'node-test']) {
      expect(isBatchableBaselineRunner(r)).toBe(false);
    }
  });

  it('never batches python, pytest, or unittest baseline runs in the scheduler', async () => {
    for (const runnerName of ['python', 'pytest', 'unittest']) {
      const calls = [];
      const h = makeHarness({
        runnerName,
        calls,
        onRun: (files) => ({ run: { outcome: 'pass', tests: { total: files.length, passed: files.length, failed: 0 }, assertionFailures: 0, exceptionFailures: 0, durationMs: 5 }, timeouts: 0, failedTests: [] }),
      });
      await h.run(twoFaults);
      expect(calls.every((c) => c.files.length === 1)).toBe(true);
      expect(calls).toHaveLength(6);
    }
  });

  it('(a) a set that is red alone (even if green in union) is not given a green baseline', async () => {
    const calls = [];
    const h = makeHarness({
      runnerName: 'vitest',
      calls,
      onRun: (files) => {
        if (files.length === 1 && files[0] === 'test/a.test.mjs') {
          return { run: { outcome: 'fail', tests: { total: 1, passed: 0, failed: 1 }, assertionFailures: 1, exceptionFailures: 0, durationMs: 5 }, timeouts: 0, failedTests: ['test/a.test.mjs::t'] };
        }
        return reportFor(files.map((f) => [f, f.endsWith('a.test.mjs') ? 2 : 4]));
      },
    });
    await h.run(twoFaults);
    const redRuns = h.baselineCache.get('test/a.test.mjs').runs;
    const greenRuns = h.baselineCache.get('test/b.test.mjs').runs;
    expect(redRuns.every((r) => r.outcome === 'pass')).toBe(false);
    expect(greenRuns).toHaveLength(3);
    expect(greenRuns.every((r) => r.outcome === 'pass')).toBe(true);
    // No union call occurred because fewer than 2 sets passed their individual run.
    expect(calls.some((c) => c.files.length > 1)).toBe(false);
  });

  it('(b) union-fails fallback measures sets individually after initial individual runs pass', async () => {
    const calls = [];
    const h = makeHarness({
      runnerName: 'jest',
      calls,
      onRun: (files) => {
        if (files.length > 1) {
          return { run: { outcome: 'fail', tests: { total: 6, passed: 5, failed: 1 }, assertionFailures: 1, exceptionFailures: 0, durationMs: 10 }, timeouts: 0, failedTests: ['test/b.test.mjs::cross'] };
        }
        return reportFor(files.map((f) => [f, f.endsWith('a.test.mjs') ? 2 : 4]));
      },
    });
    await h.run(twoFaults);
    expect(calls.some((c) => c.files.length === 2)).toBe(true);
    expect(h.baselineCache.get('test/a.test.mjs').runs).toHaveLength(3);
    expect(h.baselineCache.get('test/b.test.mjs').runs).toHaveLength(3);
    expect(h.baselineCache.get('test/a.test.mjs').runs.map((r) => r.tests.total)).toEqual([2, 2, 2]);
    expect(h.baselineCache.get('test/b.test.mjs').runs.map((r) => r.tests.total)).toEqual([4, 4, 4]);
  });

  it('preserves markUnsafe when a set fails beside another set and passes alone', async () => {
    const calls = [];
    const h = makeHarness({
      runnerName: 'vitest',
      calls,
      onRun: (files, treeIdx) => {
        // Contended parallel slot (treeIdx === 1) fails test/b; solo fresh re-measure passes.
        if (files.length === 1 && files[0] === 'test/b.test.mjs' && treeIdx === 1) {
          return { run: { outcome: 'fail', tests: { total: 4, passed: 3, failed: 1 }, assertionFailures: 1, exceptionFailures: 0, durationMs: 5 }, timeouts: 0, failedTests: ['test/b.test.mjs::port'] };
        }
        return reportFor(files.map((f) => [f, f.endsWith('a.test.mjs') ? 2 : 4]));
      },
    });
    await h.run(twoFaults);
    expect(h.unsafeWarnings.some((w) => w.includes('test/b.test.mjs') && w.includes('not parallel-safe'))).toBe(true);
    expect(h.baselineCache.get('test/b.test.mjs').runs).toHaveLength(3);
  });

  it('records baselineRuns for the exact defender file list, not aggregate union counts', async () => {
    const calls = [];
    const h = makeHarness({
      runnerName: 'vitest',
      calls,
      onRun: (files) => reportFor(files.map((f) => [f, f.endsWith('a.test.mjs') ? 2 : 5])),
    });
    await h.run(twoFaults);
    const unionCalls = calls.filter((c) => c.files.length === 2);
    expect(unionCalls).toHaveLength(2);
    expect(h.baselineCache.get('test/a.test.mjs').runs.map((r) => r.tests)).toEqual([
      { total: 2, passed: 2, failed: 0 },
      { total: 2, passed: 2, failed: 0 },
      { total: 2, passed: 2, failed: 0 },
    ]);
    expect(h.baselineCache.get('test/b.test.mjs').runs.map((r) => r.tests)).toEqual([
      { total: 5, passed: 5, failed: 0 },
      { total: 5, passed: 5, failed: 0 },
      { total: 5, passed: 5, failed: 0 },
    ]);
    expect(sliceBatchedRun({ run: { outcome: 'pass' } }, ['test/a.test.mjs'], '/repo')).toBeNull();
  });
});
