#!/usr/bin/env node
/**
 * The title and body of a cost-map refresh pull request, computed from the old and the new map, never fixed text.
 *
 *   node .github/scripts/refresh-summary.mjs unit|probe <body-file>      (prints the title; writes the body to <body-file>)
 *
 * The old map is the committed one (`git show HEAD:<file>`), the new one is the working tree the refresh just rewrote.
 * unit : per Node version, the sum of the derived shard budgets (cost x ratio x 1.15) before and after and the change in percent,
 *        and the 5 test files whose cost changed most. A refresh can raise the budgets with no human decision, so when any version's
 *        sum rises by more than RISE_MARK_PCT the title gets ` [cost up N%]` and the body's first line says so.
 * probe: the total cost of the claims and the heaviest planned shard before and after, and the 5 claims that changed most.
 * A refresh pull request is never merged by auto-merge.yml (it takes dependabot, `release:` and policy-checked Jules PRs only):
 * whoever merges it reads these numbers.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { plan, versionsOf } from '../../test/helpers/shard-plan.mjs';
import { costsFromMap, planShards, shardCount } from './shard-probe.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
/** A budget sum that rises by more than this many percent in one refresh marks the pull request. */
export const RISE_MARK_PCT = 5;
const UNIT_SHARDS = 3;
const TOP = 5;

const pct = (before, after) => (before > 0 ? ((after - before) * 100) / before : 0);
const fmtPct = (p) => `${p >= 0 ? '+' : ''}${p.toFixed(1)}%`;
const byDelta = (a, b) => Math.abs(b.delta) - Math.abs(a.delta) || (a.name < b.name ? -1 : 1);

/** Pure: the unit map's drift. `files` is the list of test files the shards are packed from. */
export function unitSummary(oldMap, newMap, files) {
  const versions = [...new Set([...versionsOf(oldMap), ...versionsOf(newMap)])].sort();
  const sumOf = (map, v) => (versionsOf(map).includes(v) ? plan(files, map, UNIT_SHARDS).byVersion[v].totalMs : 0);
  const perVersion = versions.map((v) => { const before = sumOf(oldMap, v); const after = sumOf(newMap, v); return { version: v, before, after, pct: pct(before, after) }; });
  const total = (map, name) => versionsOf(map).reduce((s, v) => s + (map.files[name]?.[v] ?? 0), 0);
  const names = [...new Set([...Object.keys(oldMap.files), ...Object.keys(newMap.files)])];
  const top = names.map((name) => ({ name, before: total(oldMap, name), after: total(newMap, name), delta: total(newMap, name) - total(oldMap, name) })).filter((r) => r.delta !== 0).sort(byDelta).slice(0, TOP);
  const rise = Math.max(0, ...perVersion.map((r) => r.pct));
  return { perVersion, top, rise, marked: rise > RISE_MARK_PCT };
}

/** Pure: the probe map's drift. */
export function probeSummary(oldMap, newMap, claimsDoc, shards) {
  const totalOf = (map) => Object.values(map.claims ?? {}).reduce((s, e) => s + (e.ms ?? 0), 0);
  const heaviest = (map) => { const { costs, sets } = costsFromMap(map); return Math.max(...planShards(claimsDoc, shards, costs, sets).map((s) => s.weight)); };
  const ids = [...new Set([...Object.keys(oldMap.claims ?? {}), ...Object.keys(newMap.claims ?? {})])];
  const ms = (map, id) => map.claims?.[id]?.ms ?? 0;
  const top = ids.map((name) => ({ name, before: ms(oldMap, name), after: ms(newMap, name), delta: ms(newMap, name) - ms(oldMap, name) })).filter((r) => r.delta !== 0).sort(byDelta).slice(0, TOP);
  const rows = { total: { before: totalOf(oldMap), after: totalOf(newMap) }, heaviest: { before: heaviest(oldMap), after: heaviest(newMap) } };
  return { ...rows, totalPct: pct(rows.total.before, rows.total.after), heaviestPct: pct(rows.heaviest.before, rows.heaviest.after), top, shards };
}

const secs = (ms) => `${(ms / 1000).toFixed(1)} s`;
const table = (rows, label) => ['| ' + label + ' | before | after | change |', '|---|---:|---:|---:|', ...rows].join('\n');

export function unitText(s) {
  const lines = [];
  if (s.marked) lines.push(`**Cost up ${s.rise.toFixed(1)}%**: a derived shard budget sum rose by more than ${RISE_MARK_PCT}% in this refresh, so the unit budgets grow with no other decision. Check the files below before merging.`, '');
  lines.push('Weekly refresh of `test/shard-costs.json`: the median normalized cost of every unit test file over the last successful runs of main, written by `.github/scripts/refresh-shard-costs.mjs`. The unit shards are packed from it and their budgets (cost x ratio x 1.15) follow from it. Opened by `refresh-costs.yml`; nothing here is edited by hand. This pull request is not auto-merged.', '');
  lines.push('Sum of the derived shard budgets, per Node version:', '', table(s.perVersion.map((r) => `| Node ${r.version} | ${secs(r.before)} | ${secs(r.after)} | ${fmtPct(r.pct)} |`), 'Version'), '');
  lines.push(`The ${s.top.length} files whose cost changed most (summed over the Node versions):`, '', table(s.top.map((r) => `| \`${r.name}\` | ${secs(r.before)} | ${secs(r.after)} | ${fmtPct(pct(r.before, r.after))} |`), 'File'));
  return lines.join('\n') + '\n';
}

export function probeText(s) {
  const lines = ['Weekly refresh of `testguard.probe-costs.json`: the median over the last successful full runs of main (normalized by each shard\'s speed), written by `.github/scripts/refresh-probe-costs.mjs`. The shard plan reads it, so the split of the full self-probe follows recent cost. Opened by `refresh-costs.yml`; nothing here is edited by hand. This pull request is not auto-merged.', ''];
  lines.push(table([`| Total cost of the claims | ${secs(s.total.before)} | ${secs(s.total.after)} | ${fmtPct(s.totalPct)} |`, `| Heaviest planned shard (of ${s.shards}) | ${secs(s.heaviest.before)} | ${secs(s.heaviest.after)} | ${fmtPct(s.heaviestPct)} |`], 'Measure'), '');
  lines.push(`The ${s.top.length} claims whose cost changed most:`, '', table(s.top.map((r) => `| \`${r.name}\` | ${secs(r.before)} | ${secs(r.after)} | ${fmtPct(pct(r.before, r.after))} |`), 'Claim'));
  return lines.join('\n') + '\n';
}

/** The title of the pull request (the script that opens it adds `chore: `). */
export const titleOf = (kind, marked, rise) => `refresh the ${kind === 'unit' ? 'unit' : 'self-probe'} shard cost map${marked ? ` [cost up ${rise.toFixed(1)}%]` : ''}`;

const readJson = (p) => JSON.parse(readFileSync(resolve(ROOT, p), 'utf8'));
const committed = (p) => JSON.parse(execFileSync('git', ['show', `HEAD:${p}`], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 26 }));

export function main(argv) {
  const [kind, bodyFile] = argv;
  if (!['unit', 'probe'].includes(kind) || !bodyFile) { console.error('usage: refresh-summary.mjs unit|probe <body-file>'); return 2; }
  if (kind === 'unit') {
    const files = execFileSync('git', ['ls-files', '-z', '--', 'test/*.test.mjs', 'spec/*.test.mjs'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean).sort();
    const s = unitSummary(committed('test/shard-costs.json'), readJson('test/shard-costs.json'), files);
    writeFileSync(bodyFile, unitText(s));
    console.log(titleOf('unit', s.marked, s.rise));
    return 0;
  }
  const s = probeSummary(committed('testguard.probe-costs.json'), readJson('testguard.probe-costs.json'), readJson('testguard.claims.json'), shardCount());
  writeFileSync(bodyFile, probeText(s));
  console.log(titleOf('probe', false, 0));
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exit(main(process.argv.slice(2))); } catch (e) { console.error(`::error::${e.message}`); process.exit(1); }
}
