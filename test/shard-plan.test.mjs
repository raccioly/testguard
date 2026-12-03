// @req FR-10
// The unit suite's CI shards: packed by recorded cost, every test file in exactly one shard, a map that
// cannot rot, and budgets that only follow the measured cost down (test/helpers/shard-plan.mjs).
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
import { BUDGET_STEP_MS, MAX_UNMAPPED_SHARE, SHARD_BUDGET_CAP_MS, TOTAL_BUDGET_CAP_MS, budgetMs, costOf, defaultCostMs, mapHealth, packShards, plan } from './helpers/shard-plan.mjs';
import { costMap, prune } from '../.github/scripts/refresh-shard-costs.mjs';

const ROOT = join(import.meta.dirname, '..');
const MAP = JSON.parse(readFileSync(join(ROOT, 'test', 'shard-costs.json'), 'utf8'));
const COUNT = 3;

/** The files vitest itself collects, optionally for one shard (this runs the real sequencer). */
function listed(shard) {
  const args = ['vitest', 'list', '--filesOnly', '--json', ...(shard ? [`--shard=${shard}/${COUNT}`] : [])];
  const r = spawnSync('npx', args, { cwd: ROOT, encoding: 'utf8', env: { ...process.env, CI: '1' } });
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout).map((e) => relative(ROOT, e.file).split('\\').join('/')).sort();
}
const map = (files) => ({ version: 1, wallPermille: 400, files });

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

describe('the committed cost map', () => {
  it('is complete enough, names no file that is gone, and its plan is inside the caps (a map that rots fails here)', () => {
    const files = listed();
    const health = mapHealth(files, MAP);
    expect(health.problems).toEqual([]);
    const { shards, totalMs, problems } = plan(files, MAP, COUNT);
    expect(problems).toEqual([]);
    expect(totalMs).toBeLessThanOrEqual(TOTAL_BUDGET_CAP_MS);
    for (const s of shards) expect(s.budgetMs).toBeLessThanOrEqual(SHARD_BUDGET_CAP_MS);
  }, 60_000);
  it('mapHealth fails on a stale entry and on more than the allowed share of unmapped files', () => {
    const m = map({ 'a.test.mjs': 1, 'gone.test.mjs': 1 });
    expect(mapHealth(['a.test.mjs'], m).problems.join()).toMatch(/no longer exist: gone\.test\.mjs/);
    const many = Array.from({ length: 100 }, (_, i) => `f${i}.test.mjs`);
    const few = map(Object.fromEntries(many.slice(0, 100 - Math.floor(100 * MAX_UNMAPPED_SHARE)).map((f) => [f, 1])));
    expect(mapHealth(many, few).problems).toEqual([]);
    expect(mapHealth(many, map(Object.fromEntries(many.slice(0, 90).map((f) => [f, 1])))).problems.join()).toMatch(/have no recorded cost/);
    expect(mapHealth(['a.test.mjs'], { files: { 'a.test.mjs': 1 } }).problems.join()).toMatch(/wallPermille/);
  });
});

describe('the shards vitest runs', () => {
  it('together are every test file, none twice, and each is the shard the plan packed', () => {
    const all = listed();
    const shards = [1, 2, 3].map((i) => listed(i));
    expect(shards.flat().sort()).toEqual(all);
    expect(new Set(shards.flat()).size).toBe(all.length);
    expect(shards.map((s) => s.length).every((n) => n > 0)).toBe(true);
    const planned = plan(all, MAP, COUNT).shards.map((s) => s.files);
    expect(shards).toEqual(planned);
  }, 60_000);
});

describe('refreshing the map from CI reports', () => {
  const report = (wall, files) => ({ startTime: 1000, testResults: Object.entries(files).map(([name, [s, e]]) => ({ name: join(ROOT, name), startTime: 1000 + s, endTime: 1000 + e })), wallMs: wall });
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
