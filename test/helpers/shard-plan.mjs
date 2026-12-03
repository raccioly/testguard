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

// THE MAP, per Node major version. A file's cost differs between Node versions (Node 20 runs shard 3 about
// 20% heavier than 22 and 24, after runner speed is removed), so `files[path]` is `{ "20": ms, "22": ms, "24": ms }`
// and `wallPermille` is `{ "20": n, ... }`, each a normalized median of the reports of that version.
// ONE packing serves every version, so a failure reproduces with the same shard number on any of them: a file is
// packed by the LARGEST of its per-version costs. A leg's BUDGET comes from its own version: the sum of its shard's
// files in that version's medians, times that version's wall-to-work ratio, times the margin. The caps hold for
// every version. A version the map does not know takes the heaviest known version's costs and ratio.

const costsOf = (map, file) => Object.values(map.files[file] ?? {});
export const versionsOf = (map) => Object.keys(map.wallPermille ?? {}).sort((a, b) => Number(a) - Number(b));

const median = (xs) => {
  const sorted = [...xs].sort((a, b) => a - b);
  if (sorted.length === 0) return 1000;
  const mid = sorted.length >> 1;
  return Math.max(1, sorted.length % 2 ? sorted[mid] : Math.floor((sorted[mid - 1] + sorted[mid]) / 2));
};

/** The cost of a file in one version: its own median there; if it has none there, its largest known cost. Undefined when the file is not in the map. */
export function costIn(file, map, major) {
  const costs = map.files[file];
  if (!costs) return undefined;
  return costs[major] ?? Math.max(...Object.values(costs));
}

/** The cost an unmapped file is given in one version: the median of the map in that version, an integer, never 0. */
export const defaultCostMs = (map, major) => median(Object.keys(map.files).map((file) => costIn(file, map, major)));

/** The version-independent packing cost: the largest per-version cost of the file; an unmapped file gets the median of those. */
export function packCostOf(file, map, fallback) {
  const costs = costsOf(map, file);
  return costs.length > 0 ? Math.max(...costs) : fallback;
}

/** `files` split over `count` shards: [{ files, costMs }], each shard's files in path order. The same for every Node version. */
export function packShards(files, map, count) {
  if (!Number.isInteger(count) || count < 1) throw new Error(`shard count must be a positive integer, got ${count}`);
  const fallback = median(Object.keys(map.files).map((file) => packCostOf(file, map)));
  const unique = [...new Set(files)];
  const order = unique.map((file) => ({ file, cost: packCostOf(file, map, fallback) }))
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

/**
 * The order the files of a shard run in: packed cost descending, ties by path (unmapped files take the same median
 * the packing gives them). Longest first keeps the heavy files from starting last and running alone at the end of the
 * shard, which is what vitest's own order (file size on CI, where there is no cache) did: 30% of shard 1's wall had
 * one file running against three workers. Pure and deterministic. Applies to every run of the suite, sharded or not.
 */
export function orderByCost(files, map) {
  const fallback = median(Object.keys(map.files).map((file) => packCostOf(file, map)));
  return [...new Set(files)]
    .map((file) => ({ file, cost: packCostOf(file, map, fallback) }))
    .sort((a, b) => b.cost - a.cost || byCodePoint(a.file, b.file))
    .map((e) => e.file);
}

/** Names the order above. The wall-to-work ratio in the map is only valid for the order it was measured with, so each leg records this beside its report and the refresh refuses to take a ratio from another one. Change it with the order. */
export const ORDER_VERSION = 1;

/** The version whose costs a leg uses: its own when the map knows it, otherwise the heaviest known version (by the sum of its file medians). */
export function resolveVersion(map, major) {
  const known = versionsOf(map);
  if (known.includes(String(major))) return { major: String(major), known: true };
  const total = (v) => Object.keys(map.files).reduce((sum, file) => sum + costIn(file, map, v), 0);
  const heaviest = known.reduce((best, v) => (total(v) > total(best) ? v : best), known[0]);
  return { major: heaviest, known: false, asked: String(major) };
}

/** What a shard's files cost in one version's medians. */
export function costInVersion(files, map, major) {
  const fallback = defaultCostMs(map, major);
  return files.reduce((sum, file) => sum + (costIn(file, map, major) ?? fallback), 0);
}

/** The runtime budget of a shard that costs `costMs` in the version `major`: its wall estimate times the margin, plus startup, rounded up to the step. */
export function budgetMs(costMs, map, major) {
  const wall = Math.ceil((costMs * map.wallPermille[major] * MARGIN_PERMILLE) / 1_000_000) + STARTUP_MS;
  return Math.ceil(wall / BUDGET_STEP_MS) * BUDGET_STEP_MS;
}

/**
 * The whole plan: the packing (one for every version) and, per version, each shard's cost and budget and the
 * verdict on the caps. `byVersion[major].shards[i]` is the shard `i + 1` as that version runs it.
 */
export function plan(files, map, count) {
  const packed = packShards(files, map, count);
  const byVersion = {};
  const problems = [];
  for (const major of versionsOf(map)) {
    const shards = packed.map((shard) => {
      const costMs = costInVersion(shard.files, map, major);
      return { costMs, budgetMs: budgetMs(costMs, map, major) };
    });
    const totalMs = shards.reduce((sum, s) => sum + s.budgetMs, 0);
    byVersion[major] = { shards, totalMs };
    if (totalMs > TOTAL_BUDGET_CAP_MS) problems.push(`Node ${major}: the shard budgets add up to ${totalMs} ms, over the ${TOTAL_BUDGET_CAP_MS} ms cap`);
    for (const [i, s] of shards.entries()) if (s.budgetMs > SHARD_BUDGET_CAP_MS) problems.push(`Node ${major}: shard ${i + 1} budget ${s.budgetMs} ms is over the ${SHARD_BUDGET_CAP_MS} ms cap`);
  }
  return { shards: packed, byVersion, problems };
}

/** The budget of shard `shard` (1-based) for a leg on Node `major`, with the notice when the version is not in the map. */
export function legBudget(planned, map, major, shard) {
  const used = resolveVersion(map, major);
  return { budgetMs: planned.byVersion[used.major].shards[shard - 1].budgetMs, ...used };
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
 * Is this leg under the per-shard cap? The wall time is divided by the leg's speed factor and the result
 * is compared with `capMs` (SHARD_BUDGET_CAP_MS): this is the guard against a runaway in one shard, and it is
 * not the budget (that is judged on the version's sum, judgeVersion below). A leg whose factor is missing,
 * from another kind of runner or absurd fails with its own message, and a leg without a wall time fails too.
 */
export function judgeShard({ wallMs, capMs = SHARD_BUDGET_CAP_MS, meta, referenceBudget }) {
  const speed = speedFactorOf(meta, referenceBudget);
  if (!speed.ok) return { ok: false, status: speed.status, message: `FAILED: ${speed.message}` };
  if (!Number.isFinite(wallMs) || wallMs <= 0) return { ok: false, status: 'no-wall', message: 'FAILED: this leg recorded no wall time, so the shard cannot be judged' };
  const normalizedMs = Math.round(normalize(wallMs, speed.factor));
  const ok = normalizedMs <= capMs;
  const facts = `wall ${wallMs} ms, speed factor ${speed.factor.toFixed(3)} (reference ${speed.ref.beforeMs.toFixed(0)} ms before, ${speed.ref.afterMs.toFixed(0)} ms after, baseline ${speed.ref.baselineMs} ms), normalized ${normalizedMs} ms, per-shard cap ${capMs} normalized ms`;
  return { ok, status: ok ? 'ok' : 'over-cap', wallMs, speedFactor: speed.factor, normalizedMs, capMs, message: ok ? `under the cap: ${facts}` : `FAILED: over the per-shard cap: ${facts}` };
}

/**
 * The verdict of one Node version: the SUM of its legs' normalized times against the sum of their derived
 * budgets (each leg records its own in its measurements). The legs of a version split the total unevenly (shards
 * packed to equal file-seconds ran 88, 105 and 123 s: a file that starts processes of its own is not file-seconds),
 * so a single leg is not judged against its own budget; the sum is. `metas` is one entry per shard, in order, each
 * { wallMs, budgetMs, referenceBefore, referenceAfter } or undefined when the leg left nothing. A missing leg, an
 * unusable factor, no wall time or no budget fails the verdict with that leg's own message; the sum is never taken
 * over fewer legs. Every leg is also under the per-shard cap.
 */
export function judgeVersion({ metas, count, referenceBudget, capMs = SHARD_BUDGET_CAP_MS, totalCapMs = TOTAL_BUDGET_CAP_MS }) {
  const legs = [];
  for (let shard = 1; shard <= count; shard++) {
    const meta = metas[shard - 1];
    if (!meta) { legs.push({ shard, ok: false, status: 'missing-leg', message: `FAILED: leg ${shard}/${count} left no measurements, so the version cannot be judged` }); continue; }
    const leg = judgeShard({ wallMs: meta.wallMs, capMs, meta, referenceBudget });
    const budgetMs = Number.isInteger(meta.budgetMs) && meta.budgetMs > 0 ? meta.budgetMs : undefined;
    legs.push({ shard, ...leg, budgetMs, ...(budgetMs === undefined && leg.ok ? { ok: false, status: 'no-budget', message: `FAILED: leg ${shard}/${count} recorded no budget, so the version cannot be judged` } : {}) });
  }
  const lines = legs.map((l) => `leg ${l.shard}/${count}: ${l.ok || Number.isFinite(l.normalizedMs) ? `normalized ${l.normalizedMs} ms${l.budgetMs ? `, own budget ${l.budgetMs} ms` : ''}${l.status === 'over-cap' ? `, OVER the per-shard cap ${capMs} ms` : ''}` : l.message}`);
  const complete = legs.every((l) => Number.isFinite(l.normalizedMs) && l.budgetMs !== undefined);
  if (!complete) return { ok: false, status: 'incomplete', legs, lines, message: `FAILED: the sum is never taken over fewer than ${count} legs; ${legs.filter((l) => !(Number.isFinite(l.normalizedMs) && l.budgetMs !== undefined)).map((l) => l.message).join(' ')}` };
  const sumMs = legs.reduce((total, l) => total + l.normalizedMs, 0);
  const budgetMs = legs.reduce((total, l) => total + l.budgetMs, 0);
  const marginPct = ((budgetMs - sumMs) * 100) / budgetMs;
  const facts = `legs ${legs.map((l) => l.normalizedMs).join(' + ')} = ${sumMs} normalized ms, budget ${budgetMs} normalized ms (the three derived budgets), margin left ${marginPct.toFixed(1)}%`;
  const over = legs.filter((l) => l.status === 'over-cap');
  if (budgetMs > totalCapMs) return { ok: false, status: 'budget-over-cap', legs, lines, sumMs, budgetMs, marginPct, message: `FAILED: the derived budgets add up to ${budgetMs} ms, over the ${totalCapMs} ms total cap: ${facts}` };
  if (over.length > 0) return { ok: false, status: 'over-cap', legs, lines, sumMs, budgetMs, marginPct, message: `FAILED: leg ${over.map((l) => l.shard).join(', ')} is over the per-shard cap ${capMs} ms: ${facts}` };
  if (sumMs > budgetMs) return { ok: false, status: 'over-budget', legs, lines, sumMs, budgetMs, marginPct, message: `FAILED: over budget: ${facts}` };
  return { ok: true, status: 'ok', legs, lines, sumMs, budgetMs, marginPct, message: `within budget: ${facts}` };
}

/** What is wrong with the map for this file list. */
export function mapHealth(files, map) {
  const listed = new Set(files);
  const unmapped = files.filter((file) => map.files[file] === undefined).sort(byCodePoint);
  const stale = Object.keys(map.files).filter((file) => !listed.has(file)).sort(byCodePoint);
  const problems = [];
  if (map.normalized !== true) problems.push('the map is not in normalized milliseconds (no `normalized: true`): rebuild it with .github/scripts/refresh-shard-costs.mjs from reports that carry a speed factor');
  const versions = versionsOf(map);
  if (versions.length === 0 || !versions.every((v) => Number.isInteger(map.wallPermille[v]) && map.wallPermille[v] > 0)) problems.push('the map has no positive integer wallPermille for each Node version');
  const malformed = Object.entries(map.files).filter(([, costs]) => !costs || typeof costs !== 'object' || Object.keys(costs).length === 0 || !Object.entries(costs).every(([v, ms]) => versions.includes(v) && Number.isInteger(ms) && ms > 0));
  if (malformed.length > 0) problems.push(`${malformed.length} map entr${malformed.length === 1 ? 'y has' : 'ies have'} no usable per-version cost: ${malformed.slice(0, 3).map(([f]) => f).join(', ')}`);
  if (files.length > 0 && unmapped.length / files.length > MAX_UNMAPPED_SHARE) problems.push(`${unmapped.length} of ${files.length} test files have no recorded cost (more than ${MAX_UNMAPPED_SHARE * 100}%): refresh the map`);
  if (stale.length > 0) problems.push(`the map names ${stale.length} file(s) that no longer exist: ${stale.slice(0, 5).join(', ')}${stale.length > 5 ? ', ...' : ''}. Run \`node .github/scripts/refresh-shard-costs.mjs --prune\` and commit test/shard-costs.json`);
  // Not a failure: the ratio is still a measured one, only for another order, so the budgets may be off until a refresh from runs of the current order.
  const staleRatio = versions.filter((v) => map.ratioOrderVersion?.[v] !== ORDER_VERSION);
  return { unmapped, stale, staleRatio, problems };
}
