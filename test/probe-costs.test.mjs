// @req NFR-05
// The full self-probe's shard plan comes from a committed map of what each claim costs (testguard.probe-costs.json), written by
// .github/scripts/refresh-probe-costs.mjs from recent full runs and never by hand. The map must be recent, name no claim that is gone,
// weigh nearly every claim, and pack into shards that are even (so the slowest shard is not far above the mean).
import { describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { MAX_AGE_DAYS, MAX_UNMAPPED, MIN_RUNS, costMap, mapHealth, prune } from '../.github/scripts/probe-costs.mjs';
import { loadRun } from '../.github/scripts/refresh-probe-costs.mjs';
import { costsFromMap, planShards } from '../.github/scripts/shard-probe.mjs';
import { ROOT } from './helpers/release-project.mjs';

const budget = JSON.parse(readFileSync(join(ROOT, 'testguard.cost-budget.json'), 'utf8'));
const REFERENCE = budget.reference;
const timing = (ms) => ({ workload: REFERENCE.workload, cpus: REFERENCE.cpus, platform: REFERENCE.platform, medianMs: ms });
const claim = (id, faults = 1) => ({ id, faults: Array.from({ length: faults }, (_, i) => ({ id: `F${i + 1}` })) });
const claimsDoc = { claims: ['A', 'B', 'C', 'D'].map((id) => claim(id)) };
const record = (id, ms, defenders = ['t/a.test.mjs']) => ({ claim: { id }, subject: { id: 'F1' }, defenders: { resolved: defenders }, detail: { baselineRuns: [], probeRuns: [{ durationMs: ms }] } });
/** One shard: the speed is the reference median in ms (200 = the baseline). */
const shard = (records, { speed = 200, finishedAt = '2026-12-01T10:00:00.000Z' } = {}) => ({ evidence: { run: { finishedAt }, records }, referenceBefore: timing(speed), referenceAfter: timing(speed) });

describe('refresh-probe-costs: the map is the median over runs of each claim\'s normalized cost', () => {
  it('takes the median of three runs, so one noisy run does not decide', () => {
    const runs = [10_000, 12_000, 90_000].map((ms) => [shard([record('A', ms), record('B', 5000)])]);
    const map = costMap(runs, claimsDoc, REFERENCE);
    expect(map.claims.A.ms).toBe(12_000);
    expect(map.claims.B.ms).toBe(5000);
    expect(map).toMatchObject({ version: 1, normalized: true, runs: 3 });
  });

  it('divides each shard\'s cost by that shard\'s own speed, so a slow runner does not look like an expensive claim', () => {
    // 30 s of work on a runner twice as slow as the baseline is 15 normalized seconds; 6 s on one twice as fast is 12. The raw median (10 s) is none of them.
    const runs = [[shard([record('A', 30_000)], { speed: 400 })], [shard([record('A', 10_000)], { speed: 200 })], [shard([record('A', 6_000)], { speed: 100 })]];
    expect(costMap(runs, claimsDoc, REFERENCE).claims.A.ms).toBe(12_000);
  });

  it('sums the records of a claim within a run, and over the shards of that run', () => {
    const run = [shard([record('A', 4000)]), shard([record('A', 6000)])];
    expect(costMap([run, run, run], claimsDoc, REFERENCE).claims.A.ms).toBe(10_000);
  });

  it('keeps the defender sets a claim is measured with, and only for the claims the claims file declares', () => {
    const run = [shard([record('A', 1000, ['t/b.test.mjs', 't/a.test.mjs']), record('Gone', 1000)])];
    const map = costMap([run, run, run], claimsDoc, REFERENCE);
    expect(map.claims.A.sets).toEqual([['t/a.test.mjs', 't/b.test.mjs']]);
    expect(map.claims.Gone).toBeUndefined();
  });

  it('records when its newest evidence was taken', () => {
    const at = (finishedAt) => [shard([record('A', 1)], { finishedAt })];
    expect(costMap([at('2026-11-01T00:00:00.000Z'), at('2026-12-02T00:00:00.000Z'), at('2026-11-20T00:00:00.000Z')], claimsDoc, REFERENCE).evidenceAt).toBe('2026-12-02T00:00:00.000Z');
  });

  it(`stops with fewer than ${MIN_RUNS} runs, with a shard whose speed is unknown, and with evidence that says no time`, () => {
    const run = [shard([record('A', 1000)])];
    expect(() => costMap([run, run], claimsDoc, REFERENCE)).toThrow(/at least 3/);
    const noSpeed = [{ evidence: { run: { finishedAt: '2026-12-01T00:00:00Z' }, records: [record('A', 1)] } }];
    expect(() => costMap([noSpeed, noSpeed, noSpeed], claimsDoc, REFERENCE)).toThrow(/run 1, shard 0/);
    const noTime = [{ ...shard([record('A', 1)]), evidence: { run: {}, records: [record('A', 1)] } }];
    expect(() => costMap([noTime, noTime, noTime], claimsDoc, REFERENCE)).toThrow(/finishedAt/);
  });

  it('--prune drops the claims that are gone and keeps the rest', () => {
    const map = { version: 1, claims: { A: { ms: 1 }, Gone: { ms: 2 } } };
    expect(Object.keys(prune(map, claimsDoc).claims)).toEqual(['A']);
  });

  it('loads a run from the selfprobe-shard-<n> directories CI uploads, and says what is missing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tg-probe-costs-'));
    expect(() => loadRun(dir)).toThrow(/no selfprobe-shard/);
    const shardDir = join(dir, 'selfprobe-shard-0');
    spawnSync('mkdir', ['-p', shardDir]);
    writeFileSync(join(shardDir, 'evidence.json'), JSON.stringify({ records: [] }));
    expect(() => loadRun(dir)).toThrow(/no reference-before\.json/);
    writeFileSync(join(shardDir, 'reference-before.json'), JSON.stringify(timing(200)));
    writeFileSync(join(shardDir, 'reference-after.json'), JSON.stringify(timing(200)));
    expect(loadRun(dir)).toHaveLength(1);
  });
});

describe('mapHealth: a map that is old, names a claim that is gone, or misses many claims fails', () => {
  const NOW = Date.parse('2026-12-10T00:00:00Z');
  const fresh = { version: 1, normalized: true, runs: 3, evidenceAt: '2026-12-01T00:00:00.000Z', claims: { A: { ms: 1 }, B: { ms: 1 }, C: { ms: 1 }, D: { ms: 1 } } };

  it('is clean for a recent map that weighs every claim', () => {
    expect(mapHealth(fresh, claimsDoc, NOW)).toEqual([]);
  });

  it(`fails when the evidence is more than ${MAX_AGE_DAYS} days old, and not before`, () => {
    const day = 86_400_000;
    const at = Date.parse(fresh.evidenceAt);
    expect(mapHealth(fresh, claimsDoc, at + MAX_AGE_DAYS * day)).toEqual([]);
    expect(mapHealth(fresh, claimsDoc, at + MAX_AGE_DAYS * day + 1).join('\n')).toMatch(/more than 30 days old/);
  });

  it('fails when it names a claim that is gone', () => {
    expect(mapHealth({ ...fresh, claims: { ...fresh.claims, Gone: { ms: 1 } } }, claimsDoc, NOW).join('\n')).toMatch(/1 claim\(s\) that are gone \(first: Gone\)/);
  });

  it(`fails when more than ${MAX_UNMAPPED * 100}% of the claims have no weight, and accepts exactly the limit`, () => {
    const twenty = { claims: Array.from({ length: 20 }, (_, i) => claim(`C${i}`)) };
    const weigh = (n) => ({ ...fresh, claims: Object.fromEntries(twenty.claims.slice(0, n).map((c) => [c.id, { ms: 1 }])) });
    expect(mapHealth(weigh(19), twenty, NOW)).toEqual([]);
    expect(mapHealth(weigh(18), twenty, NOW).join('\n')).toMatch(/2 of 20 claims have no weight/);
  });

  it('fails without a date, without normalization, or from fewer runs than the refresh takes', () => {
    expect(mapHealth({ ...fresh, evidenceAt: undefined }, claimsDoc, NOW).join('\n')).toMatch(/does not say when/);
    expect(mapHealth({ ...fresh, normalized: false }, claimsDoc, NOW).join('\n')).toMatch(/normalized/);
    expect(mapHealth({ ...fresh, runs: 2 }, claimsDoc, NOW).join('\n')).toMatch(/fewer than 3/);
  });
});

describe('the plan from the map', () => {
  it('weighs each claim by its map cost and keeps the claims that share a defender set in one shard', () => {
    // Packed one claim at a time, A and B (30 s each) would land one in each shard beside C and D (60 s each); as one unit they share a shard.
    const map = { claims: { A: { ms: 30_000, sets: [['t/shared.test.mjs']] }, B: { ms: 30_000, sets: [['t/shared.test.mjs']] }, C: { ms: 60_000, sets: [['t/c.test.mjs']] }, D: { ms: 60_000, sets: [['t/d.test.mjs']] } } };
    const { costs, sets } = costsFromMap(map);
    expect(costs.get('C')).toBe(60_000);
    expect(planShards(claimsDoc, 2, costs).find((s) => s.ids.includes('A')).ids).not.toContain('B');
    expect(planShards(claimsDoc, 2, costs, sets).find((s) => s.ids.includes('A')).ids).toContain('B');
  });
});

describe('both scripts run as commands (they share probe-costs.mjs and import neither each other)', () => {
  const refresh = join(ROOT, '.github', 'scripts', 'refresh-probe-costs.mjs');
  const plan = join(ROOT, '.github', 'scripts', 'shard-probe.mjs');
  const run = (script, args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: '' } });
  const dir = mkdtempSync(join(tmpdir(), 'tg-probe-costs-cmd-'));
  const claimsFile = join(dir, 'claims.json');
  writeFileSync(claimsFile, JSON.stringify(claimsDoc));
  const writeRun = (name, ms) => {
    const shardDir = join(dir, name, 'selfprobe-shard-0');
    mkdirSync(shardDir, { recursive: true });
    writeFileSync(join(shardDir, 'evidence.json'), JSON.stringify({ run: { finishedAt: new Date().toISOString() }, records: ['A', 'B', 'C', 'D'].map((id, i) => record(id, ms * (i + 1))) }));
    writeFileSync(join(shardDir, 'reference-before.json'), JSON.stringify(timing(200)));
    writeFileSync(join(shardDir, 'reference-after.json'), JSON.stringify(timing(200)));
    return join(dir, name);
  };
  const runs = [writeRun('r1', 1000), writeRun('r2', 2000), writeRun('r3', 3000)];
  const mapFile = join(dir, 'costs.json');

  it('refresh writes the map from three run directories, and refuses fewer', () => {
    const r = run(refresh, ['--claims', claimsFile, '--out', mapFile, ...runs]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/wrote .*4 claims, median of 3 runs/);
    const map = JSON.parse(readFileSync(mapFile, 'utf8'));
    expect(map.claims.B.ms).toBe(4000);
    expect(mapHealth(map, claimsDoc)).toEqual([]);
    const few = run(refresh, ['--claims', claimsFile, '--out', join(dir, 'few.json'), ...runs.slice(0, 2)]);
    expect(few.status).toBe(1);
    expect(few.stderr).toContain('::error::');
    expect(run(refresh, []).status).toBe(2);
  });

  it('plan reads the map the refresh wrote', () => {
    const r = run(plan, ['plan', '--shards', '2', '--claims', claimsFile, '--costs', mapFile]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^shard plan \(committed cost map of 4 claims/);
  });

  it('refresh --prune drops a claim the claims file no longer declares', () => {
    const smaller = join(dir, 'smaller.json');
    writeFileSync(smaller, JSON.stringify({ claims: claimsDoc.claims.slice(0, 3) }));
    const r = run(refresh, ['--prune', '--claims', smaller, '--out', mapFile]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('dropped 1 claims that are gone');
    expect(Object.keys(JSON.parse(readFileSync(mapFile, 'utf8')).claims)).toEqual(['A', 'B', 'C']);
  });

  it('plan with no map plans by fault count, and stops with an error on a map that is there but cannot be used', () => {
    const none = run(plan, ['plan', '--shards', '2', '--claims', claimsFile, '--costs', join(dir, 'absent.json')]);
    expect(none.status, none.stderr).toBe(0);
    expect(none.stdout).toMatch(/^shard plan \(fault count\)/);
    for (const [name, text] of [['broken.json', '{ not json'], ['empty.json', '{}'], ['list.json', '{"claims":[]}']]) {
      const file = join(dir, name);
      writeFileSync(file, text);
      const r = run(plan, ['plan', '--shards', '2', '--claims', claimsFile, '--costs', file]);
      expect(r.status, name).toBe(1);
      expect(r.stderr, name).toMatch(/::error::shard plan: the cost map .* exists but cannot be used/);
    }
    const evidence = join(dir, 'bad-evidence.json');
    writeFileSync(evidence, '{"records":"no"}');
    expect(run(plan, ['plan', '--shards', '2', '--claims', claimsFile, '--weights-from', evidence]).status).toBe(1);
  });
});

describe('the committed map', () => {
  const map = JSON.parse(readFileSync(join(ROOT, 'testguard.probe-costs.json'), 'utf8'));
  const claims = JSON.parse(readFileSync(join(ROOT, 'testguard.claims.json'), 'utf8'));

  it('is recent, names no claim that is gone and weighs nearly every claim (refresh it with .github/scripts/refresh-probe-costs.mjs from recent full runs of main)', () => {
    expect(mapHealth(map, claims)).toEqual([]);
  });

  it('packs into shards whose weights are even: the slowest is within 5% of the mean', () => {
    const { costs, sets } = costsFromMap(map);
    const count = budget.sharded.shards;
    const slices = planShards(claims, count, new Map([...costs].filter(([id]) => claims.claims.some((c) => c.id === id))), sets);
    const mean = slices.reduce((a, s) => a + s.weight, 0) / count;
    expect(Math.max(...slices.map((s) => s.weight)) / mean).toBeLessThanOrEqual(1.05);
  });

  it('is what `shard-probe.mjs plan` balances by, with no evidence document given', () => {
    const r = spawnSync(process.execPath, [join(ROOT, '.github', 'scripts', 'shard-probe.mjs'), 'plan'], { encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: '' } });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^shard plan \(committed cost map of \d+ claims, evidence of 20/);
  });
});
