// How the unit suite is split across CI shards, and what each shard may cost.
//
// vitest's own `--shard=i/n` hashes the file path, so the shards get equal FILE
// counts and unequal cost (measured wall: 57-80 s, 89-114 s and 120-179 s for
// the same three shards). This module packs the files by their recorded cost
// instead (longest first, onto the lightest shard), and derives each shard's
// runtime budget from the cost it was packed with. Pure and integer-only, so
// the same file list and the same cost map give the same shards on every Node
// version and every runner.
//
// NORMALIZED SECONDS. A runner's speed moves a shard's wall time by 25% or more between runs of one plan
// (the same shard took 80 to 138 s), so a fixed budget compared with a raw wall time fails or passes by
// the luck of the runner. Every number here is therefore in normalized milliseconds, the unit of the
// self-probe cost gate: what the work would take on the baseline runner. Each leg times the reference
// workload (.github/scripts/measure-reference.mjs) before and after its tests; its speed factor
// (src/probe/cost.mjs, assessReference) divides the wall time before it is compared with the budget,
// and divides every file duration before the map is written. The margin and the caps below are in
// normalized milliseconds too.
//
// The cost map (test/shard-costs.json) is never edited by hand: `node
// .github/scripts/refresh-shard-costs.mjs <vitest json reports>` writes it from
// the JSON reports CI uploads (artifact `shard-report-*`).

/** Each shard's budget is its packed wall estimate times this margin. CI runner speed alone moved a shard's wall by 10-25% between runs on one commit; the three budgets must also sum to at most the cap below, which 1.15 meets on the measured ratio (1.2 gave 405 s). */
export const MARGIN_PERMILLE = 1150;
/** Added to every shard's estimate: node, vitest and the config start before the first file runs. */
export const STARTUP_MS = 3000;
/** Budgets round up to this step, so a refresh that moves a number by a rounding error does not touch the workflow's gate. */
export const BUDGET_STEP_MS = 5000;
/** The three budgets together, and each alone, may not exceed these. They only go down. */
export const TOTAL_BUDGET_CAP_MS = 390_000;
export const SHARD_BUDGET_CAP_MS = 195_000;
/** A map that lacks more than this share of the test files, or names files that are gone, is rotten. */
export const MAX_UNMAPPED_SHARE = 0.05;

import { assessReference, normalize, referenceFrom } from '../../src/probe/cost.mjs';

const byCodePoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** The cost an unmapped file is given: the median of the map, an integer, never 0. */
export function defaultCostMs(map) {
  const costs = Object.values(map.files).sort((a, b) => a - b);
  if (costs.length === 0) return 1000;
  const mid = costs.length >> 1;
  return Math.max(1, costs.length % 2 ? costs[mid] : Math.floor((costs[mid - 1] + costs[mid]) / 2));
}

export const costOf = (file, map, fallback = defaultCostMs(map)) => map.files[file] ?? fallback;

/** `files` split over `count` shards: [{ files, costMs }], each shard's files in path order. */
export function packShards(files, map, count) {
  if (!Number.isInteger(count) || count < 1) throw new Error(`shard count must be a positive integer, got ${count}`);
  const fallback = defaultCostMs(map);
  const unique = [...new Set(files)];
  const order = unique.map((file) => ({ file, cost: costOf(file, map, fallback) }))
    .sort((a, b) => b.cost - a.cost || byCodePoint(a.file, b.file));
  const shards = Array.from({ length: count }, () => ({ files: [], costMs: 0 }));
  for (const { file, cost } of order) {
    let lightest = 0;
    for (let i = 1; i < count; i++) if (shards[i].costMs < shards[lightest].costMs) lightest = i;
    shards[lightest].files.push(file);
    shards[lightest].costMs += cost;
  }
  for (const shard of shards) shard.files.sort(byCodePoint);
  return shards;
}

/** The runtime budget of a shard packed to `costMs`: its wall estimate times the margin, plus startup, rounded up to the step. */
export function budgetMs(costMs, map) {
  const wall = Math.ceil((costMs * map.wallPermille * MARGIN_PERMILLE) / 1_000_000) + STARTUP_MS;
  return Math.ceil(wall / BUDGET_STEP_MS) * BUDGET_STEP_MS;
}

/** The whole plan: per shard its files, cost and budget, and the verdict on the caps. */
export function plan(files, map, count) {
  const shards = packShards(files, map, count).map((shard) => ({ ...shard, budgetMs: budgetMs(shard.costMs, map) }));
  const totalMs = shards.reduce((sum, s) => sum + s.budgetMs, 0);
  const problems = [];
  if (totalMs > TOTAL_BUDGET_CAP_MS) problems.push(`the shard budgets add up to ${totalMs} ms, over the ${TOTAL_BUDGET_CAP_MS} ms cap`);
  for (const [i, s] of shards.entries()) if (s.budgetMs > SHARD_BUDGET_CAP_MS) problems.push(`shard ${i + 1} budget ${s.budgetMs} ms is over the ${SHARD_BUDGET_CAP_MS} ms cap`);
  return { shards, totalMs, problems };
}

/** Why a leg's reference timing cannot be used, in the words the job prints. Never a number: a leg without a usable factor is not judged. */
function refusal(ref) {
  if (ref.status === 'missing') return `the reference workload was not timed on this runner (before ${ref.beforeMs ?? 'missing'} ms, after ${ref.afterMs ?? 'missing'} ms, baseline ${ref.baselineMs ?? 'missing'} ms), so the shard cannot be judged; its raw wall time is not used instead`;
  if (ref.status === 'runner-mismatch') return `the reference was timed on another kind of runner than its baseline was: ${ref.mismatch.join(' ')}`;
  return `the runner's speed factor ${ref.speedFactor?.toFixed(2)} is outside ${ref.factorRange[0]} to ${ref.factorRange[1]}, so the reference no longer measures the same thing as the tests`;
}

/** The speed factor of one leg from its measurements and the `reference` block of testguard.cost-budget.json: { ok, factor } or { ok: false, message }. */
export function speedFactorOf(meta, referenceBudget) {
  const ref = assessReference(referenceFrom({ before: meta?.referenceBefore, after: meta?.referenceAfter, budget: referenceBudget }));
  return ref.status === 'ok' ? { ok: true, factor: ref.speedFactor, ref } : { ok: false, status: ref.status, message: refusal(ref) };
}

/**
 * Is this leg inside its budget? The wall time is divided by the leg's speed factor and the result is
 * compared with the budget; a leg whose factor is missing, from another kind of runner or absurd fails
 * with its own message, and a leg without a wall time fails too.
 */
export function judgeShard({ wallMs, budgetMs: budget, meta, referenceBudget }) {
  const speed = speedFactorOf(meta, referenceBudget);
  if (!speed.ok) return { ok: false, status: speed.status, message: `FAILED: ${speed.message}` };
  if (!Number.isFinite(wallMs) || wallMs <= 0) return { ok: false, status: 'no-wall', message: 'FAILED: this leg recorded no wall time, so the shard cannot be judged' };
  const normalizedMs = Math.round(normalize(wallMs, speed.factor));
  const ok = normalizedMs <= budget;
  const facts = `wall ${wallMs} ms, speed factor ${speed.factor.toFixed(3)} (reference ${speed.ref.beforeMs.toFixed(0)} ms before, ${speed.ref.afterMs.toFixed(0)} ms after, baseline ${speed.ref.baselineMs} ms), normalized ${normalizedMs} ms, budget ${budget} normalized ms`;
  return { ok, status: ok ? 'ok' : 'over-budget', wallMs, speedFactor: speed.factor, normalizedMs, budgetMs: budget, message: ok ? `within budget: ${facts}` : `FAILED: over budget: ${facts}` };
}

/** What is wrong with the map for this file list. */
export function mapHealth(files, map) {
  const listed = new Set(files);
  const unmapped = files.filter((file) => map.files[file] === undefined).sort(byCodePoint);
  const stale = Object.keys(map.files).filter((file) => !listed.has(file)).sort(byCodePoint);
  const problems = [];
  if (map.normalized !== true) problems.push('the map is not in normalized milliseconds (no `normalized: true`): rebuild it with .github/scripts/refresh-shard-costs.mjs from reports that carry a speed factor');
  if (!Number.isInteger(map.wallPermille) || map.wallPermille <= 0) problems.push('the map has no positive integer wallPermille');
  if (files.length > 0 && unmapped.length / files.length > MAX_UNMAPPED_SHARE) problems.push(`${unmapped.length} of ${files.length} test files have no recorded cost (more than ${MAX_UNMAPPED_SHARE * 100}%): refresh the map`);
  if (stale.length > 0) problems.push(`the map names ${stale.length} file(s) that no longer exist: ${stale.slice(0, 5).join(', ')}${stale.length > 5 ? ', ...' : ''}. Run \`node .github/scripts/refresh-shard-costs.mjs --prune\` and commit test/shard-costs.json`);
  return { unmapped, stale, problems };
}
