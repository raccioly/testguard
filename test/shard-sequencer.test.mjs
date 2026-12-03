// @req FR-10
// The shard split as vitest runs it: the committed cost map is complete, names no gone file and plans inside the
// caps, and `vitest list --shard` gives the three shards the plan packed, every test file exactly once
// (test/helpers/cost-sequencer.mjs). Each test starts vitest, so these stay apart from the pure tests in
// test/shard-plan.test.mjs: a fault in the packing is then probed against the cheap file.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
import { SHARD_BUDGET_CAP_MS, TOTAL_BUDGET_CAP_MS, mapHealth, packCostOf, plan, versionsOf } from './helpers/shard-plan.mjs';
import CostSequencer from './helpers/cost-sequencer.mjs';

const ROOT = join(import.meta.dirname, '..');
const MAP = JSON.parse(readFileSync(join(ROOT, 'test', 'shard-costs.json'), 'utf8'));
const COUNT = 3;

/** The files vitest itself collects (once), or the files of one shard (this runs the real sequencer). */
let whole;
function listed(shard) {
  if (!shard && whole) return whole;
  const args = ['vitest', 'list', '--filesOnly', '--json', ...(shard ? [`--shard=${shard}/${COUNT}`] : [])];
  const r = spawnSync('npx', args, { cwd: ROOT, encoding: 'utf8', env: { ...process.env, CI: '1' } });
  expect(r.status, r.stderr).toBe(0);
  const files = JSON.parse(r.stdout).map((e) => relative(ROOT, e.file).split('\\').join('/')).sort();
  if (!shard) whole = files;
  return files;
}
describe('the committed cost map', () => {
  it('is complete enough, names no file that is gone, and its plan is inside the caps (a map that rots fails here)', () => {
    const files = listed();
    const health = mapHealth(files, MAP);
    expect(health.problems).toEqual([]);
    const { byVersion, problems } = plan(files, MAP, COUNT);
    expect(problems).toEqual([]);
    expect(versionsOf(MAP).length).toBeGreaterThan(0);
    for (const v of versionsOf(MAP)) {
      expect(byVersion[v].totalMs, `Node ${v}`).toBeLessThanOrEqual(TOTAL_BUDGET_CAP_MS);
      for (const s of byVersion[v].shards) expect(s.budgetMs, `Node ${v}`).toBeLessThanOrEqual(SHARD_BUDGET_CAP_MS);
    }
  }, 60_000);
});

describe('the shards vitest runs', () => {
  it('are the planned ones: the plan covers every test file exactly once, and the real --shard run is the planned shard (the sequencer is wired)', () => {
    const all = listed();
    const planned = plan(all, MAP, COUNT).shards.map((s) => s.files);
    expect(planned.flat().sort()).toEqual(all);
    expect(new Set(planned.flat()).size).toBe(all.length);
    expect(planned.every((files) => files.length > 0)).toBe(true);
    expect(listed(2)).toEqual(planned[1]);
  }, 60_000);
});

describe('the order inside a shard', () => {
  it('is packed cost descending, ties by path, for every run (the sequencer sorts, sharded or not), and keeps the specs of one file together in their order', () => {
    const named = Object.keys(MAP.files).sort();
    const heavy = named.reduce((a, b) => (packCostOf(b, MAP) > packCostOf(a, MAP) ? b : a));
    const light = named.reduce((a, b) => (packCostOf(b, MAP) < packCostOf(a, MAP) ? b : a));
    expect(packCostOf(heavy, MAP)).toBeGreaterThan(packCostOf(light, MAP));
    const spec = (file, project) => ({ moduleId: join(ROOT, file), project });
    const arrival = [spec(light, 'a'), spec('test/zz-unmapped.test.mjs', 'a'), spec(heavy, 'a'), spec(heavy, 'b'), ...named.slice(0, 20).map((f) => spec(f, 'a'))];
    const sorted = new CostSequencer({ config: { root: ROOT } }).sort(arrival);
    return sorted.then((out) => {
      const files = out.map((s) => relative(ROOT, s.moduleId).split('\\').join('/'));
      expect(files.slice(0, 2)).toEqual([heavy, heavy]);
      expect(out.slice(0, 2).map((s) => s.project)).toEqual(['a', 'b']);
      expect(files.at(-1)).not.toBe(heavy);
      const costs = files.map((f) => (MAP.files[f] ? packCostOf(f, MAP) : null)).filter((c) => c !== null);
      expect(costs).toEqual([...costs].sort((a, b) => b - a));
      expect(files.indexOf(light)).toBeGreaterThan(files.indexOf(heavy));
    });
  });
});
