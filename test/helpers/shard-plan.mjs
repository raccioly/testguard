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

/** What is wrong with the map for this file list. */
export function mapHealth(files, map) {
  const listed = new Set(files);
  const unmapped = files.filter((file) => map.files[file] === undefined).sort(byCodePoint);
  const stale = Object.keys(map.files).filter((file) => !listed.has(file)).sort(byCodePoint);
  const problems = [];
  if (!Number.isInteger(map.wallPermille) || map.wallPermille <= 0) problems.push('the map has no positive integer wallPermille');
  if (files.length > 0 && unmapped.length / files.length > MAX_UNMAPPED_SHARE) problems.push(`${unmapped.length} of ${files.length} test files have no recorded cost (more than ${MAX_UNMAPPED_SHARE * 100}%): refresh the map`);
  if (stale.length > 0) problems.push(`the map names ${stale.length} file(s) that no longer exist: ${stale.slice(0, 5).join(', ')}${stale.length > 5 ? ', ...' : ''}. Run \`node .github/scripts/refresh-shard-costs.mjs --prune\` and commit test/shard-costs.json`);
  return { unmapped, stale, problems };
}
