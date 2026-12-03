/**
 * The pure part of the self-probe cost map (testguard.probe-costs.json): what a claim cost in a run, the map taken over
 * several runs, and when a map is fit to plan from. No file is read or written here; `shard-probe.mjs` (the plan) and
 * `refresh-probe-costs.mjs` (the writer) both import it, and it imports neither of them (no import cycle).
 */
import { speedFactorOf } from '../../test/helpers/shard-plan.mjs';

/** The fewest runs a map is taken from: the median of fewer is one run's noise. */
export const MIN_RUNS = 3;
/** The evidence a map is taken from may be this old (days) before the map is stale. */
export const MAX_AGE_DAYS = 30;
/** The share of claims (0..1) that may have no weight in the map: they are planned by fault count. */
export const MAX_UNMAPPED = 0.05;

/** Claim id -> cost in ms from an evidence document: the sum of every run its records paid for. */
export function recordedCosts(evidence) {
  const costs = new Map();
  for (const r of evidence?.records ?? []) {
    const runs = [...(r.detail?.baselineRuns ?? []), ...(r.detail?.probeRuns ?? []), ...(r.detail?.escalationRuns ?? [])];
    costs.set(r.claim?.id, (costs.get(r.claim?.id) ?? 0) + runs.reduce((a, x) => a + (x.durationMs ?? 0), 0));
  }
  return costs;
}

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2); };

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

