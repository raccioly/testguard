// @req FR-10
// The shard split as vitest runs it: the committed cost map is complete, names no gone file and plans inside the
// caps, and `vitest list --shard` gives the three shards the plan packed, every test file exactly once
// (test/helpers/cost-sequencer.mjs). Each test starts vitest, so these stay apart from the pure tests in
// test/shard-plan.test.mjs: a fault in the packing is then probed against the cheap file.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
import { SHARD_BUDGET_CAP_MS, TOTAL_BUDGET_CAP_MS, mapHealth, plan } from './helpers/shard-plan.mjs';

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

