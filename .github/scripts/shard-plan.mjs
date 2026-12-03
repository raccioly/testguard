#!/usr/bin/env node
/**
 * The unit shards' plan, for the workflow.
 *
 *   npx vitest list --filesOnly --json | node .github/scripts/shard-plan.mjs budget <shard> <count>
 *       prints this shard's runtime budget in milliseconds; fails if the map is
 *       rotten or the budgets break their caps
 *   node .github/scripts/shard-plan.mjs check <shard> <count> --meta <shard-meta.json>
 *       the verdict on one leg: its wall time divided by its speed factor (the reference
 *       workload timed before and after its tests) against the per-shard cap, both in normalized
 *       milliseconds; prints wall, factor, normalized time and the cap; exit 1 when over the cap
 *       or when the leg has no usable speed factor
 *   node .github/scripts/shard-plan.mjs sum <count> --dir <dir> --node <major>
 *       the verdict on one Node version: reads <dir>/shard-report-<major>-<i>/shard-meta.json of each leg,
 *       adds the legs' normalized times and compares the sum with the sum of the legs' derived budgets;
 *       prints each leg, the sum, the budget and the margin left; exit 1 when over budget, when a leg is
 *       over the cap, or when any leg is missing or unusable
 *   npx vitest list --filesOnly --json | node .github/scripts/shard-plan.mjs meta <shard> <count> --wall <file> --before <file> --after <file> --out <file>
 *       writes what a leg measured and the budget its plan derived for it, to be kept beside its report
 *   ... | node .github/scripts/shard-plan.mjs table <count>
 *       prints the packing and, per Node version, every shard's cost and budget and the sum of the budgets
 *   budget and check take the Node major of the running node, or --node <major>
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ORDER_VERSION, judgeShard, judgeVersion, legBudget, mapHealth, plan } from '../../test/helpers/shard-plan.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const [command, ...rest] = process.argv.slice(2);
const flag = (name) => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : undefined; };
const readJson = (file) => (file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined);

if (command === 'sum') {
  const count = Number(rest[0]);
  const major = flag('node');
  const dir = flag('dir');
  if (!Number.isInteger(count) || count < 1 || !major || !dir) { console.error('usage: shard-plan.mjs sum <count> --dir <dir> --node <major>'); process.exit(2); }
  const metas = Array.from({ length: count }, (_, i) => readJson(join(dir, `shard-report-${major}-${i + 1}`, 'shard-meta.json')));
  const referenceBudget = JSON.parse(readFileSync(join(ROOT, 'testguard.cost-budget.json'), 'utf8')).reference;
  const verdict = judgeVersion({ metas, count, referenceBudget });
  console.log(`Node ${major}:`);
  for (const line of verdict.lines) console.log(`  ${line}`);
  if (verdict.ok) { console.log(`Node ${major} ${verdict.message}`); process.exit(0); }
  console.error(`::error::Node ${major} ${verdict.message}`);
  process.exit(1);
}
const readFilesFromStdin = () => { try { return JSON.parse(readFileSync(0, 'utf8')).map((entry) => relative(ROOT, resolve(entry.file)).split('\\').join('/')); } catch { return undefined; } };
if (command === 'meta') {
  // What one leg measured, kept beside its report, with the budget its plan derived. Missing pieces are recorded as missing, never invented.
  const wall = flag('wall') && existsSync(flag('wall')) ? Number(readFileSync(flag('wall'), 'utf8').trim()) : undefined;
  const listed = readFilesFromStdin();
  const count = Number(rest[1]);
  let budgetMs;
  if (listed) {
    const costs = JSON.parse(readFileSync(join(ROOT, 'test', 'shard-costs.json'), 'utf8'));
    const planned = plan(listed, costs, count);
    if (planned.problems.length === 0 && mapHealth(listed, costs).problems.length === 0) budgetMs = legBudget(planned, costs, process.versions.node.split('.')[0], Number(rest[0])).budgetMs;
  }
  const meta = { schemaVersion: 1, shard: Number(rest[0]), count, node: process.versions.node, orderVersion: ORDER_VERSION, wallMs: Number.isFinite(wall) ? wall : undefined, budgetMs, referenceBefore: readJson(flag('before')), referenceAfter: readJson(flag('after')) };
  writeFileSync(flag('out'), `${JSON.stringify(meta, null, 1)}\n`);
  console.log(`wrote ${flag('out')}: wall ${meta.wallMs ?? 'missing'} ms, budget ${meta.budgetMs ?? 'missing'} ms, reference ${meta.referenceBefore?.medianMs?.toFixed(0) ?? 'missing'} / ${meta.referenceAfter?.medianMs?.toFixed(0) ?? 'missing'} ms`);
  process.exit(0);
}
const files = readFilesFromStdin() ?? [];
const map = JSON.parse(readFileSync(join(ROOT, 'test', 'shard-costs.json'), 'utf8'));

const health = mapHealth(files, map);
const count = Number(command === 'budget' || command === 'check' ? rest[1] : rest[0]);
const major = flag('node') ?? process.versions.node.split('.')[0];
if (health.unmapped.length > 0) console.error(`::notice::${health.unmapped.length} test file(s) have no recorded cost and are packed at the median (a refresh is due if this shard is over its budget): ${health.unmapped.slice(0, 10).join(', ')}${health.unmapped.length > 10 ? ', ...' : ''}`);
if (health.problems.length > 0) { for (const p of health.problems) console.error(`::error::${p}`); process.exit(1); }
if (health.staleRatio.length > 0) console.error(`::notice::The wall-to-work ratio of Node ${health.staleRatio.join(', ')} was measured with another file order than the current one (order ${ORDER_VERSION}): refresh the map from runs of this order.`);
const result = plan(files, map, count);
if (result.problems.length > 0) { for (const p of result.problems) console.error(`::error::${p}`); process.exit(1); }
const leg = (shard) => {
  const b = legBudget(result, map, major, shard);
  if (!b.known) console.error(`::notice::Node ${b.asked} is not in the cost map: its costs and budget are those of Node ${b.major}, the heaviest known version. A refresh is due (node .github/scripts/refresh-shard-costs.mjs).`);
  return b;
};

if (command === 'check') {
  const shard = Number(rest[0]);
  if (!Number.isInteger(shard) || shard < 1 || shard > count) { console.error('::error::shard out of range'); process.exit(2); }
  const meta = readJson(flag('meta'));
  if (!meta) { console.error(`::error::Shard ${shard}/${count} FAILED: no measurements file (${flag('meta')}), so the shard cannot be judged`); process.exit(1); }
  const referenceBudget = JSON.parse(readFileSync(join(ROOT, 'testguard.cost-budget.json'), 'utf8')).reference;
  leg(shard); // the notice for a Node version the map does not know
  const verdict = judgeShard({ wallMs: meta.wallMs, meta, referenceBudget });
  if (verdict.ok) { console.log(`Shard ${shard}/${count} ${verdict.message}`); process.exit(0); }
  console.error(`::error::Shard ${shard}/${count} ${verdict.message}${verdict.status === 'over-cap' ? ' — something is probing far more than it should.' : ''}`);
  process.exit(1);
} else if (command === 'budget') {
  const shard = Number(rest[0]);
  if (!Number.isInteger(shard) || shard < 1 || shard > count) { console.error('::error::shard out of range'); process.exit(2); }
  console.log(leg(shard).budgetMs);
} else if (command === 'table') {
  for (const [i, s] of result.shards.entries()) console.log(`shard ${i + 1}/${count}: ${s.files.length} files, packed ${(s.costMs / 1000).toFixed(0)} s (the same files on every Node version)`);
  for (const [v, r] of Object.entries(result.byVersion)) {
    console.log(`Node ${v}: ${r.shards.map((s, i) => `shard ${i + 1} cost ${(s.costMs / 1000).toFixed(0)} s, budget ${s.budgetMs / 1000} s`).join('; ')}; budgets sum ${r.totalMs / 1000} s`);
  }
} else { console.error('usage: shard-plan.mjs budget <shard> <count> | check <shard> <count> --meta <file> | sum <count> --dir <dir> --node <major> | table <count> | meta ...'); process.exit(2); }
