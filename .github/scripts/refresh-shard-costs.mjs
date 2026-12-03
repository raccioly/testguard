#!/usr/bin/env node
/**
 * Writes test/shard-costs.json from the vitest JSON reports of CI's unit shards.
 *
 *   gh run download <run-id> -p 'shard-report-*' -D reports
 *   node .github/scripts/refresh-shard-costs.mjs reports        (a directory is searched for *.json)
 *   node .github/scripts/refresh-shard-costs.mjs a.json b.json
 *
 * Use the reports of several runs and all three Node versions: a file's cost
 * is the MEDIAN of its duration over every report, so one stalled runner does
 * not move it. `wallPermille` is total shard wall time over total file time
 * (1000 = they are equal): the unit tests run on parallel workers, so the
 * wall is less than the file seconds, and the shard budgets are derived from it
 * (test/helpers/shard-plan.mjs). Nothing in the map is edited by hand.
 *
 * A file that is not on disk (deleted or renamed since the report) is never put
 * in the map. `--prune` needs no report: it rewrites the committed map without
 * the entries whose file is gone and keeps everything else, `wallPermille`
 * included. Run it in a pull request that deletes or renames a test file; a
 * renamed file is given the median cost until the next refresh.
 *
 * A report is vitest's `--reporter=json` output. One converted from a job log
 * (no per-file start times) may carry `wallMs`, the shard's wall time, instead.
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = join(ROOT, 'test', 'shard-costs.json');

const jsonFiles = (arg) => (statSync(arg).isDirectory()
  ? readdirSync(arg, { recursive: true }).filter((f) => f.endsWith('.json')).map((f) => join(arg, f))
  : [arg]);

/** The directory a report's absolute file names share: the checkout it ran in (a CI runner's, not this machine's). */
function checkoutOf(results) {
  const parts = results.map((r) => dirname(r.name).split('/'));
  let common = parts[0];
  for (const p of parts) { let i = 0; while (i < common.length && i < p.length && common[i] === p[i]) i++; common = common.slice(0, i); }
  return common.join('/');
}

/** Pure: parsed reports in, the map out. */
export function costMap(reports, root = ROOT, exists = (file) => existsSync(join(root, file))) {
  const durations = new Map();
  let wall = 0;
  let work = 0;
  for (const report of reports) {
    const results = report.testResults ?? [];
    if (results.length === 0) continue;
    const ends = results.map((r) => r.endTime);
    wall += report.wallMs ?? Math.max(...ends) - report.startTime;
    const checkout = results.every((r) => r.name.startsWith('/') || /^[A-Za-z]:/.test(r.name)) ? checkoutOf(results) : root;
    for (const result of results) {
      const file = (result.name.startsWith(`${checkout}/`) ? result.name.slice(checkout.length + 1) : relative(root, resolve(root, result.name))).split('\\').join('/');
      const ms = Math.max(1, Math.round(result.endTime - result.startTime));
      work += ms; // a file that is gone still took that time in the shard that ran it
      if (!exists(file)) continue;
      durations.set(file, [...(durations.get(file) ?? []), ms]);
    }
  }
  if (durations.size === 0 || work === 0) throw new Error('no test file durations in the reports');
  const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2); };
  const files = Object.fromEntries([...durations].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([file, ms]) => [file, median(ms)]));
  return { version: 1, wallPermille: Math.round((wall * 1000) / work), reports: reports.filter((r) => (r.testResults ?? []).length > 0).length, files };
}

/** Pure: the map without the entries `exists` says are gone. */
export function prune(map, exists = (file) => existsSync(join(ROOT, file))) {
  return { ...map, files: Object.fromEntries(Object.entries(map.files).filter(([file]) => exists(file))) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--prune') {
    const before = JSON.parse(readFileSync(OUT, 'utf8'));
    const after = prune(before);
    writeFileSync(OUT, `${JSON.stringify(after, null, 1)}\n`);
    console.log(`pruned ${relative(ROOT, OUT)}: dropped ${Object.keys(before.files).length - Object.keys(after.files).length} entries for files that are gone`);
    process.exit(0);
  }
  if (args.length === 0) { console.error('usage: refresh-shard-costs.mjs <report.json | directory> ... | --prune'); process.exit(2); }
  const reports = args.flatMap(jsonFiles).map((f) => JSON.parse(readFileSync(f, 'utf8')));
  const map = costMap(reports);
  writeFileSync(OUT, `${JSON.stringify(map, null, 1)}\n`);
  console.log(`wrote ${relative(ROOT, OUT)}: ${Object.keys(map.files).length} files from ${map.reports} reports, wallPermille ${map.wallPermille}`);
}
