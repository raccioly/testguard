#!/usr/bin/env node
/**
 * Writes test/shard-costs.json from the vitest JSON reports of CI's unit shards.
 *
 *   gh run download <run-id> -p 'shard-report-*' -D reports
 *   node .github/scripts/refresh-shard-costs.mjs reports        (a directory is searched for *.json)
 *   node .github/scripts/refresh-shard-costs.mjs a.json b.json
 *
 * Durations are NORMALIZED and kept per Node major version: each report is read with the shard-meta.json beside it (the wall time and
 * the reference timings of the leg that wrote it), its speed factor divides every duration, and a report
 * without a usable factor stops the refresh. The map says `normalized: true`; the shard budgets and
 * their caps are in normalized milliseconds (test/helpers/shard-plan.mjs).
 *
 * The per-file medians use every report. The wall-to-work ratio is only valid for the file ORDER it was measured
 * with (ORDER_VERSION in test/helpers/shard-plan.mjs, recorded in each report's shard-meta.json; older reports have
 * none): it is taken from the reports of the current order only. For a Node version with no such report the refresh
 * stops, unless `--keep-ratio` says to keep the committed ratio for that version (the map then records which order
 * that ratio belongs to, `ratioOrderVersion`).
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
import { ORDER_VERSION, speedFactorOf } from '../../test/helpers/shard-plan.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = join(ROOT, 'test', 'shard-costs.json');

const jsonFiles = (arg) => (statSync(arg).isDirectory()
  ? readdirSync(arg, { recursive: true }).filter((f) => f.endsWith('.json') && !f.endsWith('shard-meta.json')).map((f) => join(arg, f))
  : [arg]);

/** A report from disk with the speed factor of its leg, read from the shard-meta.json beside it; a report without a usable one stops the refresh. */
function loadReport(file, referenceBudget) {
  const report = JSON.parse(readFileSync(file, 'utf8'));
  const metaFile = join(dirname(file), 'shard-meta.json');
  if (!existsSync(metaFile)) throw new Error(`${file}: no shard-meta.json beside it, so its speed is unknown`);
  const speed = speedFactorOf(JSON.parse(readFileSync(metaFile, 'utf8')), referenceBudget);
  if (!speed.ok) throw new Error(`${file}: ${speed.message}`);
  const major = String(JSON.parse(readFileSync(metaFile, 'utf8')).node ?? '').split('.')[0];
  return { ...report, speedFactor: speed.factor, nodeMajor: major, orderVersion: JSON.parse(readFileSync(metaFile, 'utf8')).orderVersion ?? 0 };
}

/** The directory a report's absolute file names share: the checkout it ran in (a CI runner's, not this machine's). */
function checkoutOf(results) {
  const parts = results.map((r) => dirname(r.name).split('/'));
  let common = parts[0];
  for (const p of parts) { let i = 0; while (i < common.length && i < p.length && common[i] === p[i]) i++; common = common.slice(0, i); }
  return common.join('/');
}

/**
 * Pure: parsed reports in, the map out, in normalized milliseconds and per Node major version. Each report
 * carries the `speedFactor` of the leg that wrote it and its `nodeMajor`; a report without either stops the
 * refresh, because a guessed speed or version would put a wrong number in the map.
 */
export function costMap(reports, root = ROOT, exists = (file) => existsSync(join(root, file)), { previous, keepRatio = false } = {}) {
  const durations = new Map(); // file -> major -> [ms]
  const wall = {};
  const work = {};
  const counts = {};
  for (const [i, report] of reports.entries()) {
    const results = report.testResults ?? [];
    if (results.length === 0) continue;
    const factor = report.speedFactor;
    if (!(typeof factor === 'number' && Number.isFinite(factor) && factor > 0)) throw new Error(`report ${i + 1} has no usable speed factor: durations are only recorded normalized`);
    const major = String(report.nodeMajor ?? '');
    if (!/^[1-9][0-9]*$/.test(major)) throw new Error(`report ${i + 1} does not say which Node version ran it: durations are recorded per version`);
    const ends = results.map((r) => r.endTime);
    counts[major] = (counts[major] ?? 0) + 1;
    const currentOrder = report.orderVersion === ORDER_VERSION;
    if (currentOrder) wall[major] = (wall[major] ?? 0) + (report.wallMs ?? Math.max(...ends) - report.startTime) / factor;
    const checkout = results.every((r) => r.name.startsWith('/') || /^[A-Za-z]:/.test(r.name)) ? checkoutOf(results) : root;
    for (const result of results) {
      const file = (result.name.startsWith(`${checkout}/`) ? result.name.slice(checkout.length + 1) : relative(root, resolve(root, result.name))).split('\\').join('/');
      const ms = Math.max(1, Math.round((result.endTime - result.startTime) / factor));
      if (currentOrder) work[major] = (work[major] ?? 0) + ms; // a file that is gone still took that time in the shard that ran it
      if (!exists(file)) continue;
      const perVersion = durations.get(file) ?? {};
      perVersion[major] = [...(perVersion[major] ?? []), ms];
      durations.set(file, perVersion);
    }
  }
  if (durations.size === 0) throw new Error('no test file durations in the reports');
  const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2); };
  const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const files = Object.fromEntries([...durations].sort(([a], [b]) => order(a, b)).map(([file, perVersion]) => [file, Object.fromEntries(Object.entries(perVersion).sort(([a], [b]) => Number(a) - Number(b)).map(([major, ms]) => [major, median(ms)]))]));
  const majors = Object.keys(counts).sort((a, b) => Number(a) - Number(b));
  const wallPermille = {};
  const ratioOrderVersion = {};
  for (const m of majors) {
    if (work[m] > 0) { wallPermille[m] = Math.round((wall[m] * 1000) / work[m]); ratioOrderVersion[m] = ORDER_VERSION; continue; }
    const kept = previous?.wallPermille?.[m];
    if (!keepRatio || !kept) throw new Error(`no report of file order ${ORDER_VERSION} for Node ${m}: the wall-to-work ratio is only valid for the order it was measured with. Run CI on the current order and refresh from those reports${kept ? ', or pass --keep-ratio to keep the committed ratio for now' : ''}.`);
    wallPermille[m] = kept;
    ratioOrderVersion[m] = previous.ratioOrderVersion?.[m] ?? 0;
  }
  return { version: 2, normalized: true, wallPermille, ratioOrderVersion, reports: Object.fromEntries(majors.map((m) => [m, counts[m]])), files };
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
  if (args.length === 0) { console.error('usage: refresh-shard-costs.mjs [--keep-ratio] <report.json | directory> ... | --prune'); process.exit(2); }
  const referenceBudget = JSON.parse(readFileSync(join(ROOT, 'testguard.cost-budget.json'), 'utf8')).reference;
  const reports = args.filter((a) => a !== '--keep-ratio').flatMap(jsonFiles).map((f) => loadReport(f, referenceBudget));
  const previous = JSON.parse(readFileSync(OUT, 'utf8'));
  const map = costMap(reports, ROOT, undefined, { previous, keepRatio: args.includes('--keep-ratio') });
  writeFileSync(OUT, `${JSON.stringify(map, null, 1)}\n`);
  console.log(`wrote ${relative(ROOT, OUT)}: ${Object.keys(map.files).length} files; per Node version, reports ${JSON.stringify(map.reports)}, wallPermille ${JSON.stringify(map.wallPermille)}`);
}
