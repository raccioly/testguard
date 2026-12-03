#!/usr/bin/env node
/**
 * Writes testguard.probe-costs.json: what each claim costs the full self-probe, for the shard plan.
 *
 *   gh run download <run-id> -R raccioly/testguard -p 'selfprobe-shard-*' -D evidence/<run-id>      (3 or more runs of main)
 *   node .github/scripts/refresh-probe-costs.mjs evidence/*          (each argument is one run: a directory of selfprobe-shard-<n>/)
 *   node .github/scripts/refresh-probe-costs.mjs --prune             (no evidence needed: drops the claims that are gone)
 *
 *   --claims <file>   the claims file (default testguard.claims.json)
 *   --out <file>      the map to write (default testguard.probe-costs.json)
 *
 * The weekly workflow .github/workflows/refresh-costs.yml runs this on the last full runs of main and opens a pull request when
 * the map changed. The shard plan (`shard-probe.mjs plan`) reads the map, so the split is a pure function of what is committed:
 * the same partition on every run, on every machine, with no artifact to fetch. Nothing in the map is edited by hand.
 *
 * What a claim costs, how the median is taken and when a map is stale are in probe-costs.mjs (the pure part this file writes).
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { costMap, mapHealth, prune } from './probe-costs.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));

/** One run from disk: every `selfprobe-shard-<n>` directory under `dir` holds evidence.json and the two reference timings. */
export function loadRun(dir) {
  const shardDirs = readdirSync(dir).filter((n) => n.startsWith('selfprobe-shard-')).sort().map((n) => join(dir, n)).filter((p) => statSync(p).isDirectory());
  if (shardDirs.length === 0) throw new Error(`${dir}: no selfprobe-shard-<n> directory (download them with gh run download -p 'selfprobe-shard-*')`);
  return shardDirs.map((p) => {
    for (const f of ['evidence.json', 'reference-before.json', 'reference-after.json']) if (!existsSync(join(p, f))) throw new Error(`${p}: no ${f}, so its speed is unknown`);
    return { evidence: readJson(join(p, 'evidence.json')), referenceBefore: readJson(join(p, 'reference-before.json')), referenceAfter: readJson(join(p, 'reference-after.json')) };
  });
}

export function main(argv) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { prune: { type: 'boolean' }, claims: { type: 'string' }, out: { type: 'string' } } });
  const claimsDoc = readJson(resolve(values.claims ?? join(ROOT, 'testguard.claims.json')));
  const out = resolve(values.out ?? join(ROOT, 'testguard.probe-costs.json'));
  if (values.prune) {
    const before = readJson(out);
    const after = prune(before, claimsDoc);
    writeFileSync(out, `${JSON.stringify(after, null, 1)}\n`);
    console.log(`pruned ${relative(ROOT, out)}: dropped ${Object.keys(before.claims).length - Object.keys(after.claims).length} claims that are gone`);
    return 0;
  }
  if (positionals.length === 0) { console.error('usage: refresh-probe-costs.mjs [--claims <file>] [--out <file>] <run-directory> <run-directory> <run-directory> ... | --prune'); return 2; }
  const referenceBudget = readJson(join(ROOT, 'testguard.cost-budget.json')).reference;
  const map = costMap(positionals.map((d) => loadRun(resolve(d))), claimsDoc, referenceBudget);
  writeFileSync(out, `${JSON.stringify(map, null, 1)}\n`);
  console.log(`wrote ${relative(ROOT, out)}: ${Object.keys(map.claims).length} claims, median of ${map.runs} runs, evidence of ${map.evidenceAt}`);
  for (const p of mapHealth(map, claimsDoc)) console.error(`::warning::${p}`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exit(main(process.argv.slice(2))); } catch (e) { console.error(`::error::${e.message}`); process.exit(1); }
}
