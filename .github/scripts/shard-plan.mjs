#!/usr/bin/env node
/**
 * The unit shards' plan, for the workflow.
 *
 *   npx vitest list --filesOnly --json | node .github/scripts/shard-plan.mjs budget <shard> <count>
 *       prints this shard's runtime budget in milliseconds; fails if the map is
 *       rotten or the budgets break their caps
 *   npx vitest list --filesOnly --json | node .github/scripts/shard-plan.mjs check <shard> <count> --meta <shard-meta.json>
 *       the verdict on one leg: its wall time divided by its speed factor (the reference
 *       workload timed before and after its tests) against its budget, both in normalized
 *       milliseconds; prints wall, factor, normalized time and budget; exit 1 when over budget
 *       or when the leg has no usable speed factor
 *   meta <shard> <count> --wall <file> --before <file> --after <file> --out <file>
 *       writes what a leg measured, to be kept beside its report
 *   ... | node .github/scripts/shard-plan.mjs table <count>
 *       prints the packing and, per Node version, every shard's cost and budget and the sum of the budgets
 *   budget and check take the Node major of the running node, or --node <major>
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ORDER_VERSION, judgeShard, legBudget, mapHealth, plan } from '../../test/helpers/shard-plan.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const [command, ...rest] = process.argv.slice(2);
const flag = (name) => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : undefined; };
const readJson = (file) => (file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined);

if (command === 'meta') {
  // What one leg measured, kept beside its report. Missing pieces are recorded as missing, never invented.
  const wall = flag('wall') && existsSync(flag('wall')) ? Number(readFileSync(flag('wall'), 'utf8').trim()) : undefined;
  const meta = { schemaVersion: 1, shard: Number(rest[0]), count: Number(rest[1]), node: process.versions.node, orderVersion: ORDER_VERSION, wallMs: Number.isFinite(wall) ? wall : undefined, referenceBefore: readJson(flag('before')), referenceAfter: readJson(flag('after')) };
  writeFileSync(flag('out'), `${JSON.stringify(meta, null, 1)}\n`);
  console.log(`wrote ${flag('out')}: wall ${meta.wallMs ?? 'missing'} ms, reference ${meta.referenceBefore?.medianMs?.toFixed(0) ?? 'missing'} / ${meta.referenceAfter?.medianMs?.toFixed(0) ?? 'missing'} ms`);
  process.exit(0);
}
const files = JSON.parse(readFileSync(0, 'utf8')).map((entry) => relative(ROOT, resolve(entry.file)).split('\\').join('/'));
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
  const verdict = judgeShard({ wallMs: meta.wallMs, budgetMs: leg(shard).budgetMs, meta, referenceBudget });
  if (verdict.ok) { console.log(`Shard ${shard}/${count} ${verdict.message}`); process.exit(0); }
  console.error(`::error::Shard ${shard}/${count} ${verdict.message}${verdict.status === 'over-budget' ? ' — something is probing far more than it should.' : ''}`);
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
} else { console.error('usage: shard-plan.mjs budget <shard> <count> | check <shard> <count> --meta <file> | table <count> | meta ...'); process.exit(2); }
