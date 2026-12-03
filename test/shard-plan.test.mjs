// @req FR-10
// The unit suite's CI shards: packed by recorded cost with one packing for every Node version, every test file in
// exactly one shard, a map that cannot rot, budgets from each leg's own Node version, caps per version, and a
// verdict in normalized time (test/helpers/shard-plan.mjs).
import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { BUDGET_STEP_MS, ORDER_VERSION, orderByCost, MAX_UNMAPPED_SHARE, SHARD_BUDGET_CAP_MS, TOTAL_BUDGET_CAP_MS, budgetMs, costIn, defaultCostMs, judgeShard, judgeVersion, legBudget, mapHealth, packCostOf, packShards, plan, resolveVersion, speedFactorOf } from './helpers/shard-plan.mjs';
import { costMap, prune } from '../.github/scripts/refresh-shard-costs.mjs';

const ROOT = join(import.meta.dirname, '..');

/** A map: a number is that file's cost on every version, an object its own per-version costs. */
const map = (files, wall = { 20: 400, 22: 400, 24: 400 }) => ({
  version: 2,
  normalized: true,
  wallPermille: wall,
  files: Object.fromEntries(Object.entries(files).map(([f, c]) => [f, typeof c === 'number' ? Object.fromEntries(Object.keys(wall).map((v) => [v, c])) : c])),
});

describe('packShards', () => {
  it('puts every file in exactly one shard, longest first onto the lightest, and is deterministic in the input order', () => {
    const m = map({ 'a.test.mjs': 90, 'b.test.mjs': 60, 'c.test.mjs': 50, 'd.test.mjs': 40, 'e.test.mjs': 10 });
    const files = Object.keys(m.files);
    const packed = packShards(files, m, 2);
    expect(packed.map((s) => s.files)).toEqual([['a.test.mjs', 'd.test.mjs'], ['b.test.mjs', 'c.test.mjs', 'e.test.mjs']]);
    expect(packed.map((s) => s.costMs)).toEqual([130, 120]);
    expect(packShards([...files].reverse(), m, 2)).toEqual(packed);
    expect(packed.flatMap((s) => s.files).sort()).toEqual(files);
  });
  it('breaks ties by path, not by the order files arrive in', () => {
    const m = map({ 'x.test.mjs': 5, 'y.test.mjs': 5, 'z.test.mjs': 5 });
    expect(packShards(['z.test.mjs', 'x.test.mjs', 'y.test.mjs'], m, 2)).toEqual(packShards(['x.test.mjs', 'y.test.mjs', 'z.test.mjs'], m, 2));
  });
  it('gives a file the map does not know the median cost, never 0, and still places it', () => {
    const m = map({ 'a.test.mjs': 10, 'b.test.mjs': 30, 'c.test.mjs': 50 });
    expect(defaultCostMs(m, '22')).toBe(30);
    expect(packCostOf('new.test.mjs', m, 30)).toBe(30);
    expect(defaultCostMs(map({}), '22')).toBeGreaterThan(0);
    const packed = packShards(['a.test.mjs', 'b.test.mjs', 'c.test.mjs', 'new.test.mjs'], m, 2);
    expect(packed.flatMap((s) => s.files).sort()).toEqual(['a.test.mjs', 'b.test.mjs', 'c.test.mjs', 'new.test.mjs']);
    expect(packed.reduce((a, s) => a + s.costMs, 0)).toBe(120);
  });
  it('refuses a shard count that is not a positive integer', () => {
    expect(() => packShards(['a'], map({}), 0)).toThrow(/positive integer/);
    expect(() => packShards(['a'], map({}), 1.5)).toThrow(/positive integer/);
  });
  it('is one packing for every Node version: a file is packed by its largest per-version cost, so a shard holds the same files on Node 20, 22 and 24', () => {
    // On Node 20 the file "heavy" costs 100, on 22 and 24 only 10: packed by its own version's cost it would move shard.
    const m = map({ 'heavy.test.mjs': { 20: 100, 22: 10, 24: 10 }, 'a.test.mjs': 60, 'b.test.mjs': 50 });
    expect(packCostOf('heavy.test.mjs', m)).toBe(100);
    const packed = packShards(Object.keys(m.files), m, 2);
    expect(packed.map((s) => s.files)).toEqual([['heavy.test.mjs'], ['a.test.mjs', 'b.test.mjs']]);
    const planned = plan(Object.keys(m.files), m, 2);
    expect(planned.shards.map((s) => s.files)).toEqual(packed.map((s) => s.files)); // the plan is that packing, whatever version a leg runs
    // ...while each version sums its shards in its own medians
    expect(planned.byVersion[20].shards.map((s) => s.costMs)).toEqual([100, 110]);
    expect(planned.byVersion[22].shards.map((s) => s.costMs)).toEqual([10, 110]);
  });
});

describe('the order a shard runs in', () => {
  it('is packed cost descending, ties by path, an unmapped file at the median, whatever order the files arrive in', () => {
    const m = map({ 'a.test.mjs': 10, 'b.test.mjs': 90, 'c.test.mjs': 90, 'd.test.mjs': { 20: 5, 22: 50, 24: 20 }, 'e.test.mjs': 30 });
    const want = ['b.test.mjs', 'c.test.mjs', 'd.test.mjs', 'new.test.mjs', 'e.test.mjs', 'a.test.mjs'];
    // d is ranked by its largest per-version cost (50); new.test.mjs is not mapped and takes the median of the packing costs (50), so it ties with d and sorts after it by path
    expect(orderByCost(['a.test.mjs', 'e.test.mjs', 'new.test.mjs', 'c.test.mjs', 'd.test.mjs', 'b.test.mjs'], m)).toEqual(want);
    expect(orderByCost([...want].reverse(), m)).toEqual(want);
    expect(orderByCost(['a.test.mjs', 'a.test.mjs'], m)).toEqual(['a.test.mjs']);
  });
});

describe('budgets follow the packed cost, from the leg own Node version', () => {
  it('is the wall estimate times one margin, plus startup, rounded up to the step', () => {
    const m = map({});
    expect(budgetMs(100_000, m, '22')).toBe(50_000); // 100 s x 0.4 x 1.15 = 46 s, + 3 s startup = 49 s, rounded up to the 5 s step
    expect(budgetMs(0, m, '22') % BUDGET_STEP_MS).toBe(0);
    expect(budgetMs(200_000, m, '22')).toBeGreaterThan(budgetMs(100_000, m, '22'));
  });
  it('comes from the leg version: its own medians and its own wall-to-work ratio', () => {
    const m = map({ 'a.test.mjs': { 20: 100_000, 22: 50_000, 24: 50_000 } }, { 20: 400, 22: 600, 24: 400 });
    const planned = plan(['a.test.mjs'], m, 1);
    expect(legBudget(planned, m, '20', 1)).toMatchObject({ budgetMs: budgetMs(100_000, m, '20'), known: true, major: '20' });
    expect(legBudget(planned, m, '22', 1).budgetMs).toBe(budgetMs(50_000, m, '22'));
    expect(budgetMs(50_000, m, '22')).not.toBe(budgetMs(50_000, m, '24')); // the ratio is the version's too
    expect(legBudget(planned, m, '20', 1).budgetMs).not.toBe(legBudget(planned, m, '24', 1).budgetMs);
  });
  it('a Node version the map does not know takes the heaviest known version, and says so; it never fails open and never throws', () => {
    const m = map({ 'a.test.mjs': { 20: 100_000, 22: 50_000 }, 'b.test.mjs': { 20: 100_000, 22: 50_000 } }, { 20: 400, 22: 400 });
    expect(resolveVersion(m, '26')).toMatchObject({ major: '20', known: false, asked: '26' });
    expect(resolveVersion(m, '22')).toMatchObject({ major: '22', known: true });
    const planned = plan(Object.keys(m.files), m, 1);
    expect(legBudget(planned, m, '26', 1)).toMatchObject({ budgetMs: planned.byVersion[20].shards[0].budgetMs, known: false });
    // a file with a cost on some versions and not others takes its largest known cost
    const partial = map({ 'a.test.mjs': { 20: 90, 22: 40 } }, { 20: 400, 22: 400, 24: 400 });
    expect(costIn('a.test.mjs', partial, '24')).toBe(90);
    expect(costIn('a.test.mjs', partial, '22')).toBe(40);
    expect(costIn('missing.test.mjs', partial, '22')).toBeUndefined();
  });
  it('checks the caps for every version: one version over the total cap fails although the others fit', () => {
    const three = map({ 'a.test.mjs': { 20: 300_000, 22: 100_000, 24: 100_000 }, 'b.test.mjs': { 20: 300_000, 22: 100_000, 24: 100_000 }, 'c.test.mjs': { 20: 300_000, 22: 100_000, 24: 100_000 } });
    const result = plan(Object.keys(three.files), three, 3);
    expect(result.byVersion[20].shards.every((s) => s.budgetMs <= SHARD_BUDGET_CAP_MS)).toBe(true);
    expect(result.byVersion[20].totalMs).toBeGreaterThan(TOTAL_BUDGET_CAP_MS);
    expect(result.byVersion[22].totalMs).toBeLessThanOrEqual(TOTAL_BUDGET_CAP_MS);
    expect(result.problems).toEqual([expect.stringMatching(/Node 20: the shard budgets add up to .* over the 390000 ms cap/)]);
  });
  it('fails when one shard of one version is over its own cap although the total is inside', () => {
    const one = map({ 'a.test.mjs': { 20: 500_000, 22: 1000, 24: 1000 } });
    const result = plan(['a.test.mjs'], one, 1);
    expect(result.byVersion[20].totalMs).toBeLessThanOrEqual(TOTAL_BUDGET_CAP_MS);
    expect(result.problems).toEqual([expect.stringMatching(/Node 20: shard 1 budget .* over the 195000 ms cap/)]);
    expect(plan(['a.test.mjs'], map({ 'a.test.mjs': 1000 }), 3).problems).toEqual([]);
  });
});

describe('the map is refused when it rots', () => {
  it('mapHealth fails on a stale entry and on more than the allowed share of unmapped files', () => {
    const m = map({ 'a.test.mjs': 1, 'gone.test.mjs': 1 });
    expect(mapHealth(['a.test.mjs'], m).problems.join()).toMatch(/no longer exist: gone\.test\.mjs/);
    const many = Array.from({ length: 100 }, (_, i) => `f${i}.test.mjs`);
    const few = map(Object.fromEntries(many.slice(0, 100 - Math.floor(100 * MAX_UNMAPPED_SHARE)).map((f) => [f, 1])));
    expect(mapHealth(many, few).problems).toEqual([]);
    expect(mapHealth(many, map(Object.fromEntries(many.slice(0, 90).map((f) => [f, 1])))).problems.join()).toMatch(/have no recorded cost/);
    expect(mapHealth(['a.test.mjs'], { normalized: true, wallPermille: {}, files: { 'a.test.mjs': { 22: 1 } } }).problems.join()).toMatch(/wallPermille for each Node version/);
  });
  it('a map that is not in normalized milliseconds is refused: raw durations against a normalized budget would be a different unit', () => {
    expect(mapHealth(['a.test.mjs'], { ...map({ 'a.test.mjs': 1 }), normalized: undefined }).problems.join()).toMatch(/not in normalized milliseconds/);
    expect(mapHealth(['a.test.mjs'], map({ 'a.test.mjs': 1 })).problems).toEqual([]);
  });
  it('an entry without a usable per-version cost is refused', () => {
    expect(mapHealth(['a.test.mjs'], map({ 'a.test.mjs': {} })).problems.join()).toMatch(/no usable per-version cost: a\.test\.mjs/);
    expect(mapHealth(['a.test.mjs'], map({ 'a.test.mjs': { 20: 0 } })).problems.join()).toMatch(/no usable per-version cost/);
    expect(mapHealth(['a.test.mjs'], map({ 'a.test.mjs': { 18: 5 } })).problems.join()).toMatch(/no usable per-version cost/);
  });
});

describe('refreshing the map from CI reports', () => {
  const report = (wall, files, speedFactor = 1, nodeMajor = 22, orderVersion = ORDER_VERSION) => ({ speedFactor, nodeMajor, orderVersion, startTime: 1000, testResults: Object.entries(files).map(([name, [s, e]]) => ({ name: join(ROOT, name), startTime: 1000 + s, endTime: 1000 + e })), wallMs: wall });
  it('takes the median duration per file and per Node version, and the wall-to-work ratio per version', () => {
    const reports = [
      report(100, { 'a.test.mjs': [0, 100], 'b.test.mjs': [0, 40] }),
      report(100, { 'a.test.mjs': [0, 300], 'b.test.mjs': [0, 40] }),
      report(100, { 'a.test.mjs': [0, 200] }),
      report(50, { 'a.test.mjs': [0, 500] }, 1, 20),
    ];
    const m = costMap(reports, ROOT, () => true);
    expect(m.files).toEqual({ 'a.test.mjs': { 20: 500, 22: 200 }, 'b.test.mjs': { 22: 40 } });
    expect(m.reports).toEqual({ 20: 1, 22: 3 });
    expect(m.wallPermille).toEqual({ 20: 100, 22: Math.round((300 * 1000) / 680) });
    expect(() => costMap([], ROOT)).toThrow(/no test file durations/);
  });
  it('divides every duration and the wall time by the speed factor of the report that carries it, and refuses a report without one', () => {
    const slow = report(200, { 'a.test.mjs': [0, 400] }, 2);
    const fast = report(100, { 'a.test.mjs': [0, 100] }, 0.5);
    const m = costMap([slow, fast], ROOT, () => true);
    expect(m.files).toEqual({ 'a.test.mjs': { 22: 200 } }); // 400/2 and 100/0.5, in normalized ms
    expect(m.normalized).toBe(true);
    expect(m.wallPermille[22]).toBe(Math.round(((200 / 2 + 100 / 0.5) * 1000) / (200 + 200)));
    for (const bad of [undefined, 0, -1, NaN, 'x']) expect(() => costMap([{ ...slow, speedFactor: bad }], ROOT, () => true)).toThrow(/no usable speed factor/);
  });
  it('takes the wall-to-work ratio only from reports of the current file order; the per-file medians use every report', () => {
    const old = report(100, { 'a.test.mjs': [0, 400] }, 1, 22, ORDER_VERSION - 1);
    const now = report(100, { 'a.test.mjs': [0, 200] });
    const m = costMap([old, now], ROOT, () => true);
    expect(m.files).toEqual({ 'a.test.mjs': { 22: 300 } }); // the median of 400 and 200
    expect(m.wallPermille[22]).toBe(500); // 100 / 200: the old-order report's 100 / 400 is not in it
    expect(m.ratioOrderVersion).toEqual({ 22: ORDER_VERSION });
  });
  it('refuses to produce a ratio when no report has the current order, unless the committed ratio is kept on purpose, and then says which order it belongs to', () => {
    const old = [report(100, { 'a.test.mjs': [0, 400] }, 1, 22, ORDER_VERSION - 1), { ...report(100, { 'a.test.mjs': [0, 400] }), orderVersion: undefined }];
    expect(() => costMap(old, ROOT, () => true)).toThrow(/no report of file order \d+ for Node 22/);
    const previous = { wallPermille: { 22: 469 }, ratioOrderVersion: { 22: 0 } };
    expect(() => costMap(old, ROOT, () => true, { previous })).toThrow(/no report of file order/);
    const kept = costMap(old, ROOT, () => true, { previous, keepRatio: true });
    expect(kept.wallPermille).toEqual({ 22: 469 });
    expect(kept.ratioOrderVersion).toEqual({ 22: 0 });
    expect(mapHealth(['a.test.mjs'], { ...map({ 'a.test.mjs': 1 }), ratioOrderVersion: { 20: ORDER_VERSION, 22: 0, 24: ORDER_VERSION } }).staleRatio).toEqual(['22']);
  });
  it('refuses a report that does not say which Node version ran it, instead of guessing one', () => {
    for (const bad of [undefined, '', 'x', 0]) expect(() => costMap([{ ...report(100, { 'a.test.mjs': [0, 100] }), nodeMajor: bad }], ROOT, () => true)).toThrow(/does not say which Node version/);
  });
  it('never puts a file that is not on disk in the map, so a report that still names a renamed file cannot bring it back', () => {
    const m = costMap([report(100, { 'a.test.mjs': [0, 100], 'gone.test.mjs': [0, 400] })], ROOT, (f) => f !== 'gone.test.mjs');
    expect(Object.keys(m.files)).toEqual(['a.test.mjs']);
    expect(m.wallPermille[22]).toBe(Math.round((100 * 1000) / 500)); // the gone file's time still counts as work the shard did
  });
  it('--prune drops only the entries whose file is gone and keeps everything else, wallPermille included', () => {
    const before = map({ 'a.test.mjs': 5, 'gone.test.mjs': 9, 'b.test.mjs': 7 }, { 22: 372 });
    expect(prune(before, (f) => f !== 'gone.test.mjs')).toEqual(map({ 'a.test.mjs': 5, 'b.test.mjs': 7 }, { 22: 372 }));
    expect(mapHealth(['a.test.mjs'], before).problems.join()).toMatch(/refresh-shard-costs\.mjs --prune/);
  });
});

describe('a leg is judged in normalized time, against the per-shard cap', () => {
  const referenceBudget = { workload: 'w', baselineMs: 200, cpus: 4, platform: 'linux' };
  const timing = (medianMs, over = {}) => ({ workload: 'w', medianMs, cpus: 4, platform: 'linux', ...over });
  const meta = (before, after) => ({ referenceBefore: timing(before), referenceAfter: timing(after) });
  const judge = (wallMs, m, cap = 100_000) => judgeShard({ wallMs, capMs: cap, meta: m, referenceBudget });

  it('compares the wall time divided by the speed factor, not the wall time: the same work passes on a slow runner and on a fast one', () => {
    const slow = judge(130_000, meta(260, 260)); // factor 1.3: 130 s of wall is 100 s of normalized work
    expect(slow).toMatchObject({ ok: true, status: 'ok', normalizedMs: 100_000 });
    expect(slow.speedFactor).toBeCloseTo(1.3, 6);
    expect(judge(77_000, meta(154, 154))).toMatchObject({ ok: true, normalizedMs: 100_000 }); // factor 0.77
    // a wall time inside the cap in raw seconds is over it once the runner is known to have been fast
    expect(judge(90_000, meta(160, 160))).toMatchObject({ ok: false, status: 'over-cap', normalizedMs: 112_500 });
    expect(judge(90_000, meta(160, 160)).message).toMatch(/^FAILED: over the per-shard cap: wall 90000 ms, speed factor 0\.800 .*normalized 112500 ms, per-shard cap 100000 normalized ms/);
  });

  it('the cap is the plan\'s own per-shard cap unless told otherwise (no new constant)', () => {
    const wall = SHARD_BUDGET_CAP_MS + 1000;
    expect(judgeShard({ wallMs: wall, meta: meta(200, 200), referenceBudget })).toMatchObject({ ok: false, status: 'over-cap', capMs: SHARD_BUDGET_CAP_MS });
    expect(judgeShard({ wallMs: SHARD_BUDGET_CAP_MS, meta: meta(200, 200), referenceBudget }).ok).toBe(true);
  });

  it('fails closed, with its own message, when the factor is missing, from another kind of runner, or absurd; it never falls back to the wall time', () => {
    const missing = judge(10_000, { referenceBefore: timing(200) });
    expect(missing).toMatchObject({ ok: false, status: 'missing' });
    expect(missing.message).toMatch(/not timed on this runner.*raw wall time is not used instead/);
    expect(judge(10_000, undefined)).toMatchObject({ ok: false, status: 'missing' });
    expect(judge(10_000, { referenceBefore: timing(200, { workload: 'other' }), referenceAfter: timing(200) })).toMatchObject({ ok: false, status: 'missing' });
    const mismatch = judge(10_000, { referenceBefore: timing(200, { cpus: 2 }), referenceAfter: timing(200) });
    expect(mismatch).toMatchObject({ ok: false, status: 'runner-mismatch' });
    expect(mismatch.message).toMatch(/another kind of runner/);
    for (const ms of [50, 600]) {
      const absurd = judge(10_000, meta(ms, ms));
      expect(absurd).toMatchObject({ ok: false, status: 'out-of-range' });
      expect(absurd.message).toMatch(/outside 0\.5 to 2\.5/);
    }
    expect(judge(undefined, meta(200, 200))).toMatchObject({ ok: false, status: 'no-wall' });
    expect(judge(0, meta(200, 200))).toMatchObject({ ok: false, status: 'no-wall' });
  });

  it('speedFactorOf reads the same two timings the cost gate reads', () => {
    expect(speedFactorOf(meta(180, 220), referenceBudget)).toMatchObject({ ok: true, factor: 1 });
    expect(speedFactorOf(meta(0, 220), referenceBudget).ok).toBe(false);
  });
});

describe('a Node version is judged on the sum of its three legs', () => {
  const referenceBudget = { workload: 'w', baselineMs: 200, cpus: 4, platform: 'linux' };
  const timing = (medianMs, over = {}) => ({ workload: 'w', medianMs, cpus: 4, platform: 'linux', ...over });
  // a leg of a runner at the baseline speed: wall = normalized
  const leg = (wallMs, budgetMs = 110_000, over = {}) => ({ wallMs, budgetMs, referenceBefore: timing(200), referenceAfter: timing(200), ...over });
  const judge = (metas) => judgeVersion({ metas, count: 3, referenceBudget });

  it('passes when the sum is within the sum of the budgets, whatever the split (88, 105 and 123 s against 3 x 125 s)', () => {
    const v = judge([leg(88_000, 125_000), leg(105_000, 125_000), leg(123_000, 125_000)]);
    expect(v).toMatchObject({ ok: true, status: 'ok', sumMs: 316_000, budgetMs: 375_000 });
    expect(v.marginPct).toBeCloseTo(15.7, 1);
    expect(v.message).toMatch(/^within budget: legs 88000 \+ 105000 \+ 123000 = 316000 normalized ms, budget 375000 normalized ms .*margin left 15\.7%/);
    expect(v.lines).toHaveLength(3);
  });

  it('adds the legs\' own budgets: unequal budgets are summed, not the first one times three', () => {
    const v = judge([leg(100_000, 50_000), leg(100_000, 150_000), leg(100_000, 150_000)]);
    expect(v).toMatchObject({ ok: true, sumMs: 300_000, budgetMs: 350_000 });
  });

  it('fails over budget when the sum is over the sum of the budgets although every leg is under the cap', () => {
    const v = judge([leg(100_000, 90_000), leg(100_000, 90_000), leg(100_000, 90_000)]);
    expect(v).toMatchObject({ ok: false, status: 'over-budget', sumMs: 300_000, budgetMs: 270_000 });
    expect(v.message).toMatch(/^FAILED: over budget: legs 100000 \+ 100000 \+ 100000 = 300000 normalized ms, budget 270000/);
  });

  it('fails a leg over the per-shard cap although the sum is within budget', () => {
    const v = judge([leg(SHARD_BUDGET_CAP_MS + 5000, 120_000), leg(10_000, 120_000), leg(10_000, 120_000)]);
    expect(v).toMatchObject({ ok: false, status: 'over-cap' });
    expect(v.message).toMatch(/leg 1 is over the per-shard cap/);
  });

  it('never takes a sum over fewer than three legs: a missing leg, a leg with no usable factor, no wall or no budget fails the version with its own message', () => {
    const missing = judge([leg(50_000), undefined, leg(50_000)]);
    expect(missing).toMatchObject({ ok: false, status: 'incomplete' });
    expect(missing.sumMs).toBeUndefined();
    expect(missing.message).toMatch(/never taken over fewer than 3 legs.*leg 2\/3 left no measurements/);
    const nofactor = judge([leg(50_000), leg(50_000, 110_000, { referenceAfter: undefined }), leg(50_000)]);
    expect(nofactor).toMatchObject({ ok: false, status: 'incomplete' });
    expect(nofactor.message).toMatch(/not timed on this runner/);
    expect(judge([leg(50_000), leg(undefined), leg(50_000)]).message).toMatch(/no wall time/);
    const nobudget = judge([leg(50_000), leg(50_000, null), leg(50_000)]);
    expect(nobudget).toMatchObject({ ok: false, status: 'incomplete' });
    expect(nobudget.message).toMatch(/leg 2\/3 recorded no budget/);
  });

  it('refuses derived budgets that add up to more than the total cap', () => {
    const v = judge([leg(10_000, TOTAL_BUDGET_CAP_MS / 3 + 1000), leg(10_000, TOTAL_BUDGET_CAP_MS / 3 + 1000), leg(10_000, TOTAL_BUDGET_CAP_MS / 3 + 1000)]);
    expect(v).toMatchObject({ ok: false, status: 'budget-over-cap' });
  });

  it('normalizes each leg with its own speed factor before adding', () => {
    // a slow runner (factor 1.25) and a fast one (0.8): 125 s and 80 s of wall are both 100 s of normalized work
    const v = judge([leg(125_000, 110_000, { referenceBefore: timing(250), referenceAfter: timing(250) }), leg(80_000, 110_000, { referenceBefore: timing(160), referenceAfter: timing(160) }), leg(100_000)]);
    expect(v).toMatchObject({ ok: true, sumMs: 300_000 });
  });
});
