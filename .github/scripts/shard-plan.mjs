#!/usr/bin/env node
/**
 * The unit shards' plan, for the workflow.
 *
 *   npx vitest list --filesOnly --json | node .github/scripts/shard-plan.mjs budget <shard> <count>
 *       prints this shard's runtime budget in milliseconds; fails if the map is
 *       rotten or the budgets break their caps
 *   ... | node .github/scripts/shard-plan.mjs table <count>
 *       prints every shard's files, packed cost and budget
 */
import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mapHealth, plan } from '../../test/helpers/shard-plan.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const [command, ...rest] = process.argv.slice(2);
const files = JSON.parse(readFileSync(0, 'utf8')).map((entry) => relative(ROOT, resolve(entry.file)).split('\\').join('/'));
const map = JSON.parse(readFileSync(join(ROOT, 'test', 'shard-costs.json'), 'utf8'));

const health = mapHealth(files, map);
const count = Number(command === 'budget' ? rest[1] : rest[0]);
const result = plan(files, map, count);
if (health.unmapped.length > 0) console.error(`::notice::${health.unmapped.length} test file(s) have no recorded cost and are packed at the median (a refresh is due if this shard is over its budget): ${health.unmapped.slice(0, 10).join(', ')}${health.unmapped.length > 10 ? ', ...' : ''}`);
const problems = [...health.problems, ...result.problems];
if (problems.length > 0) { for (const p of problems) console.error(`::error::${p}`); process.exit(1); }

if (command === 'budget') {
  const shard = Number(rest[0]);
  if (!Number.isInteger(shard) || shard < 1 || shard > count) { console.error('::error::shard out of range'); process.exit(2); }
  console.log(result.shards[shard - 1].budgetMs);
} else if (command === 'table') {
  for (const [i, s] of result.shards.entries()) console.log(`shard ${i + 1}/${count}: ${s.files.length} files, packed ${(s.costMs / 1000).toFixed(0)} s, budget ${s.budgetMs / 1000} s`);
  console.log(`budgets sum ${result.totalMs / 1000} s`);
} else { console.error('usage: shard-plan.mjs budget <shard> <count> | table <count>'); process.exit(2); }
