#!/usr/bin/env node
/**
 * Writes testguard.probe-costs.json: what each claim costs the full self-probe, for the shard plan.
 *
 *   gh run download <run-id> -R raccioly/testguard -p 'selfprobe-shard-*' -D evidence/<run-id>      (3 or more runs of main)
 *   node .github/scripts/refresh-probe-costs.mjs evidence/*          (each argument is one run: a directory of selfprobe-shard-<n>/)
 *   node .github/scripts/refresh-probe-costs.mjs --prune             (no evidence needed: drops the claims that are gone)
 *
 * The shard plan (`shard-probe.mjs plan`) reads this map, so the split is a pure function of what is committed: the same
 * partition on every run, on every machine, with no artifact to fetch. Nothing in the map is edited by hand.
 *
 * A claim's cost in one run is the sum of the runs its records paid for (see recordedCosts in shard-probe.mjs), divided by the
 * speed factor of the shard that measured it (the reference workload each shard times before and after its probe, the same
 * normalization the cost gate uses). Its cost in the map is the MEDIAN of that over the runs, so one slow runner or one noisy
 * run does not move it. The defender sets are kept with it: claims that share one are a single unit of the plan.
 *
 * The map says when its newest evidence was taken (`evidenceAt`). `mapHealth` fails when that is older than MAX_AGE_DAYS, when it
 * names a claim that is gone, or when more than MAX_UNMAPPED of the claims have no weight (test/probe-costs.test.mjs holds it).
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { recordedCosts } from './shard-probe.mjs';
import { speedFactorOf } from '../../test/helpers/shard-plan.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const MAP_FILE = join(ROOT, 'testguard.probe-costs.json');
/** The fewest runs a map is taken from: the median of fewer is one run's noise. */
export const MIN_RUNS = 3;
/** The evidence a map is taken from may be this old (days) before the map is stale. */
export const MAX_AGE_DAYS = 30;
/** The share of claims (0..1) that may have no weight in the map: they are planned by fault count. */
export const MAX_UNMAPPED = 0.05;

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2); };
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));

/**
 * Pure: runs in, the map out. A run is a list of shards `{ evidence, referenceBefore, referenceAfter }`; each shard's costs are
 * normalized by its own speed factor (a shard without a usable one stops the refresh: a guessed speed would put a wrong number in
 * the map). Only the claims of `claimsDoc` are recorded.
 */
export function costMap(runs, claimsDoc, referenceBudget) {
  if (runs.length < MIN_RUNS) throw new Error(`${runs.length} run(s) given: the map is the median over at least ${MIN_RUNS}, so one noisy run cannot decide the split`);
  const declared = new Set((claimsDoc.claims ?? []).map((c) => c.id));
  const perClaim = new Map(); // id -> [normalized ms per run]
  const sets = new Map(); // id -> Set of sorted-file-list keys
  let evidenceAt = '';
  for (const [i, shards] of runs.entries()) {
    const run = new Map();
    for (const [j, shard] of shards.entries()) {
      const speed = speedFactorOf({ referenceBefore: shard.referenceBefore, referenceAfter: shard.referenceAfter }, referenceBudget);
      if (!speed.ok) throw new Error(`run ${i + 1}, shard ${j}: ${speed.message}`);
      for (const [id, ms] of recordedCosts(shard.evidence)) if (declared.has(id)) run.set(id, (run.get(id) ?? 0) + ms / speed.factor);
      for (const r of shard.evidence?.records ?? []) {
        if (!declared.has(r.claim?.id) || !r.defenders?.resolved?.length) continue;
        const set = sets.get(r.claim.id) ?? new Set();
        set.add(JSON.stringify([...r.defenders.resolved].sort()));
        sets.set(r.claim.id, set);
      }
      const at = shard.evidence?.run?.finishedAt ?? shard.evidence?.run?.startedAt;
      if (at && at > evidenceAt) evidenceAt = at;
    }
    for (const [id, ms] of run) perClaim.set(id, [...(perClaim.get(id) ?? []), ms]);
  }
  if (perClaim.size === 0) throw new Error('no claim costs in the runs');
  if (!evidenceAt) throw new Error('the evidence says when it was taken nowhere (run.finishedAt), so the map could not tell how old it is');
  const claims = Object.fromEntries([...perClaim].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([id, xs]) => [id, { ms: Math.round(median(xs)), sets: [...(sets.get(id) ?? [])].sort().map((k) => JSON.parse(k)) }]));
  return { version: 1, normalized: true, evidenceAt, runs: runs.length, claims };
}

/** Pure: the map without the claims `claimsDoc` no longer declares. */
export function prune(map, claimsDoc) {
  const declared = new Set((claimsDoc.claims ?? []).map((c) => c.id));
  return { ...map, claims: Object.fromEntries(Object.entries(map.claims).filter(([id]) => declared.has(id))) };
}

/**
 * Pure: what is wrong with `map` for `claimsDoc` at time `now` (ms): a list of problems, empty when it is fit to plan from.
 * A map that rots fails here, in the pull request that makes it rot (a claim removed, many claims added) or when it ages.
 */
export function mapHealth(map, claimsDoc, now = Date.now()) {
  const problems = [];
  const declared = new Set((claimsDoc.claims ?? []).map((c) => c.id));
  const gone = Object.keys(map?.claims ?? {}).filter((id) => !declared.has(id));
  if (gone.length) problems.push(`the map names ${gone.length} claim(s) that are gone (first: ${gone[0]}): run refresh-probe-costs.mjs --prune`);
  const unmapped = [...declared].filter((id) => !(id in (map?.claims ?? {})));
  if (declared.size > 0 && unmapped.length / declared.size > MAX_UNMAPPED) problems.push(`${unmapped.length} of ${declared.size} claims have no weight in the map (more than ${Math.round(MAX_UNMAPPED * 100)}%, first: ${unmapped[0]}): refresh it from recent evidence`);
  const at = Date.parse(map?.evidenceAt ?? '');
  if (!Number.isFinite(at)) problems.push('the map does not say when its evidence was taken (evidenceAt)');
  else if (now - at > MAX_AGE_DAYS * 86_400_000) problems.push(`the map's evidence is from ${map.evidenceAt}, more than ${MAX_AGE_DAYS} days old: refresh it from ${MIN_RUNS} or more recent full runs of main`);
  if (map?.normalized !== true) problems.push('the map is not in normalized milliseconds');
  if ((map?.runs ?? 0) < MIN_RUNS) problems.push(`the map is the median of ${map?.runs ?? 0} run(s), fewer than ${MIN_RUNS}`);
  return problems;
}

/** One run from disk: every `selfprobe-shard-<n>` directory under `dir` holds evidence.json and the two reference timings. */
export function loadRun(dir) {
  const shardDirs = readdirSync(dir).filter((n) => n.startsWith('selfprobe-shard-')).sort().map((n) => join(dir, n)).filter((p) => statSync(p).isDirectory());
  if (shardDirs.length === 0) throw new Error(`${dir}: no selfprobe-shard-<n> directory (download them with gh run download -p 'selfprobe-shard-*')`);
  return shardDirs.map((p) => {
    for (const f of ['evidence.json', 'reference-before.json', 'reference-after.json']) if (!existsSync(join(p, f))) throw new Error(`${p}: no ${f}, so its speed is unknown`);
    return { evidence: readJson(join(p, 'evidence.json')), referenceBefore: readJson(join(p, 'reference-before.json')), referenceAfter: readJson(join(p, 'reference-after.json')) };
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const claimsDoc = readJson(join(ROOT, 'testguard.claims.json'));
  if (args.length === 1 && args[0] === '--prune') {
    const before = readJson(MAP_FILE);
    const after = prune(before, claimsDoc);
    writeFileSync(MAP_FILE, `${JSON.stringify(after, null, 1)}\n`);
    console.log(`pruned ${relative(ROOT, MAP_FILE)}: dropped ${Object.keys(before.claims).length - Object.keys(after.claims).length} claims that are gone`);
    process.exit(0);
  }
  if (args.length === 0) { console.error('usage: refresh-probe-costs.mjs <run-directory> <run-directory> <run-directory> ... | --prune'); process.exit(2); }
  const referenceBudget = readJson(join(ROOT, 'testguard.cost-budget.json')).reference;
  const map = costMap(args.map((d) => loadRun(resolve(d))), claimsDoc, referenceBudget);
  writeFileSync(MAP_FILE, `${JSON.stringify(map, null, 1)}\n`);
  const problems = mapHealth(map, claimsDoc);
  console.log(`wrote ${relative(ROOT, MAP_FILE)}: ${Object.keys(map.claims).length} claims, median of ${map.runs} runs, evidence of ${map.evidenceAt}`);
  for (const p of problems) console.error(`::warning::${p}`);
}
