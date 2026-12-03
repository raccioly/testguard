// @req FR-10
// The unit suite's CI shards: packed by recorded cost, every test file in exactly one shard, a map that
// cannot rot, and budgets that only follow the measured cost down (test/helpers/shard-plan.mjs).
import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { BUDGET_STEP_MS, MAX_UNMAPPED_SHARE, SHARD_BUDGET_CAP_MS, TOTAL_BUDGET_CAP_MS, budgetMs, costOf, defaultCostMs, judgeShard, mapHealth, packShards, plan, speedFactorOf } from './helpers/shard-plan.mjs';
import { costMap, prune } from '../.github/scripts/refresh-shard-costs.mjs';

const ROOT = join(import.meta.dirname, '..');

const map = (files) => ({ version: 1, normalized: true, wallPermille: 400, files });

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
    expect(defaultCostMs(m)).toBe(30);
    expect(costOf('new.test.mjs', m)).toBe(30);
    expect(defaultCostMs(map({}))).toBeGreaterThan(0);
    const packed = packShards(['a.test.mjs', 'b.test.mjs', 'c.test.mjs', 'new.test.mjs'], m, 2);
    expect(packed.flatMap((s) => s.files).sort()).toEqual(['a.test.mjs', 'b.test.mjs', 'c.test.mjs', 'new.test.mjs']);
    expect(packed.reduce((a, s) => a + s.costMs, 0)).toBe(120);
  });
  it('refuses a shard count that is not a positive integer', () => {
    expect(() => packShards(['a'], map({}), 0)).toThrow(/positive integer/);
    expect(() => packShards(['a'], map({}), 1.5)).toThrow(/positive integer/);
  });
});

describe('budgets follow the packed cost', () => {
  it('is the wall estimate times one margin, plus startup, rounded up to the step', () => {
    const m = map({});
    expect(budgetMs(100_000, m)).toBe(50_000); // 100 s x 0.4 x 1.15 = 46 s, + 3 s startup = 49 s, rounded up to the 5 s step
    expect(budgetMs(0, m) % BUDGET_STEP_MS).toBe(0);
    expect(budgetMs(200_000, m)).toBeGreaterThan(budgetMs(100_000, m));
  });
  it('fails when the budgets add up to more than the total cap although no shard is over its own', () => {
    const three = map({ 'a.test.mjs': 300_000, 'b.test.mjs': 300_000, 'c.test.mjs': 300_000 });
    const result = plan(Object.keys(three.files), three, 3);
    expect(result.shards.every((s) => s.budgetMs <= SHARD_BUDGET_CAP_MS)).toBe(true);
    expect(result.totalMs).toBeGreaterThan(TOTAL_BUDGET_CAP_MS);
    expect(result.problems).toEqual([expect.stringMatching(/add up to .* over the 390000 ms cap/)]);
  });
  it('fails when one shard is over its own cap although the total is inside', () => {
    const one = map({ 'a.test.mjs': 500_000 });
    const result = plan(['a.test.mjs'], one, 1);
    expect(result.totalMs).toBeLessThanOrEqual(TOTAL_BUDGET_CAP_MS);
    expect(result.problems).toEqual([expect.stringMatching(/shard 1 budget .* over the 195000 ms cap/)]);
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
    expect(mapHealth(['a.test.mjs'], { files: { 'a.test.mjs': 1 } }).problems.join()).toMatch(/wallPermille/);
  });
  it('a map that is not in normalized milliseconds is refused: raw durations against a normalized budget would be a different unit', () => {
    expect(mapHealth(['a.test.mjs'], { version: 1, wallPermille: 400, files: { 'a.test.mjs': 1 } }).problems.join()).toMatch(/not in normalized milliseconds/);
    expect(mapHealth(['a.test.mjs'], map({ 'a.test.mjs': 1 })).problems).toEqual([]);
  });
});

describe('refreshing the map from CI reports', () => {
  const report = (wall, files, speedFactor = 1) => ({ speedFactor, startTime: 1000, testResults: Object.entries(files).map(([name, [s, e]]) => ({ name: join(ROOT, name), startTime: 1000 + s, endTime: 1000 + e })), wallMs: wall });
  it('takes the median duration per file over the reports and the wall-to-work ratio over all of them', () => {
    const reports = [
      report(100, { 'a.test.mjs': [0, 100], 'b.test.mjs': [0, 40] }),
      report(100, { 'a.test.mjs': [0, 300], 'b.test.mjs': [0, 40] }),
      report(100, { 'a.test.mjs': [0, 200] }),
    ];
    const m = costMap(reports, ROOT, () => true);
    expect(m.files).toEqual({ 'a.test.mjs': 200, 'b.test.mjs': 40 });
    expect(m.reports).toBe(3);
    expect(m.wallPermille).toBe(Math.round((300 * 1000) / 680));
    expect(() => costMap([], ROOT)).toThrow(/no test file durations/);
  });
  it('divides every duration and the wall time by the speed factor of the report that carries it, and refuses a report without one', () => {
    const slow = report(200, { 'a.test.mjs': [0, 400] }, 2);
    const fast = report(100, { 'a.test.mjs': [0, 100] }, 0.5);
    const m = costMap([slow, fast], ROOT, () => true);
    expect(m.files).toEqual({ 'a.test.mjs': 200 }); // 400/2 and 100/0.5, in normalized ms
    expect(m.normalized).toBe(true);
    expect(m.wallPermille).toBe(Math.round(((200 / 2 + 100 / 0.5) * 1000) / (200 + 200)));
    for (const bad of [undefined, 0, -1, NaN, 'x']) expect(() => costMap([{ ...slow, speedFactor: bad }], ROOT, () => true)).toThrow(/no usable speed factor/);
  });
  it('never puts a file that is not on disk in the map, so a report that still names a renamed file cannot bring it back', () => {
    const m = costMap([report(100, { 'a.test.mjs': [0, 100], 'gone.test.mjs': [0, 400] })], ROOT, (f) => f !== 'gone.test.mjs');
    expect(Object.keys(m.files)).toEqual(['a.test.mjs']);
    expect(m.wallPermille).toBe(Math.round((100 * 1000) / 500)); // the gone file's time still counts as work the shard did
  });
  it('--prune drops only the entries whose file is gone and keeps everything else, wallPermille included', () => {
    const before = { version: 1, wallPermille: 372, reports: 80, files: { 'a.test.mjs': 5, 'gone.test.mjs': 9, 'b.test.mjs': 7 } };
    expect(prune(before, (f) => f !== 'gone.test.mjs')).toEqual({ version: 1, wallPermille: 372, reports: 80, files: { 'a.test.mjs': 5, 'b.test.mjs': 7 } });
    expect(mapHealth(['a.test.mjs'], before).problems.join()).toMatch(/refresh-shard-costs\.mjs --prune/);
  });
});

describe('a leg is judged in normalized time', () => {
  const referenceBudget = { workload: 'w', baselineMs: 200, cpus: 4, platform: 'linux' };
  const timing = (medianMs, over = {}) => ({ workload: 'w', medianMs, cpus: 4, platform: 'linux', ...over });
  const meta = (before, after) => ({ referenceBefore: timing(before), referenceAfter: timing(after) });
  const judge = (wallMs, m, budget = 100_000) => judgeShard({ wallMs, budgetMs: budget, meta: m, referenceBudget });

  it('compares the wall time divided by the speed factor, not the wall time: the same work passes on a slow runner and on a fast one', () => {
    const slow = judge(130_000, meta(260, 260)); // factor 1.3: 130 s of wall is 100 s of normalized work
    expect(slow).toMatchObject({ ok: true, status: 'ok', normalizedMs: 100_000 });
    expect(slow.speedFactor).toBeCloseTo(1.3, 6);
    expect(judge(77_000, meta(154, 154))).toMatchObject({ ok: true, normalizedMs: 100_000 }); // factor 0.77
    // a wall time inside the budget in raw seconds is over it once the runner is known to have been fast
    expect(judge(90_000, meta(160, 160))).toMatchObject({ ok: false, status: 'over-budget', normalizedMs: 112_500 });
    expect(judge(90_000, meta(160, 160)).message).toMatch(/^FAILED: over budget: wall 90000 ms, speed factor 0\.800 .*normalized 112500 ms, budget 100000 normalized ms/);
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
