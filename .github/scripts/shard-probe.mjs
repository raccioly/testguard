#!/usr/bin/env node
/**
 * Shard the full self-probe across CI jobs, and put the result back together
 * without changing a verdict.
 *
 *   plan    [--shards <n>] --claims <file> [--costs <map.json> | --weights-from <evidence.json>]
 *             Assigns every claim to exactly one shard, balanced by recorded cost:
 *             the committed map testguard.probe-costs.json (written by
 *             refresh-probe-costs.mjs from recent full runs: the median of normalized
 *             cost per claim) or, when asked, one evidence document; a claim with no
 *             recorded cost is balanced by fault count.
 *             <n> defaults to `sharded.shards` of testguard.cost-budget.json.
 *             Deterministic. Writes `shards=<json array of comma-joined claim ids>`
 *             and `indexes=<[0..n-1]>` (the CI matrix) to $GITHUB_OUTPUT and prints the balance. Computed ONCE, in one job,
 *             so every shard works from the same partition.
 *   merge   --dir <dir> --claims <file> --out <file>
 *             Reads <dir>/<shard>/evidence.json, requires every fault of every claim to
 *             appear exactly once across them (a missing, duplicated or unknown
 *             fault fails), and writes ONE evidence document in the claims file's order.
 *   compare <a.json> <b.json>
 *             The two evidence documents must give the same verdict for every
 *             claim/fault they share; exit 1 otherwise.
 */
import { existsSync, readdirSync, readFileSync, statSync, appendFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { recordedOriginSummary } from '../../spec/lib/origins.mjs';
import { parseArgs } from 'node:util';
import { mapHealth, recordedCosts } from './probe-costs.mjs';

export { recordedCosts };

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
const key = (claimId, faultId) => `${claimId}/${faultId}`;


/**
 * The defender sets each claim is measured with: key -> claim ids. A baseline
 * is measured once per defender SET, so two shards that each hold a fault of
 * one set each pay for it. The sets come from the last full evidence (what the
 * probe actually resolved, discovery included) and, for a claim it has no record
 * of, from the claim's own `defendedBy`. A claim with neither is its own unit.
 */
export function defenderSets(claimsDoc, evidence) {
  const keysByClaim = new Map();
  const add = (id, files) => {
    if (!files?.length) return;
    const set = keysByClaim.get(id) ?? new Set();
    set.add([...files].sort().join('\n'));
    keysByClaim.set(id, set);
  };
  for (const r of evidence?.records ?? []) add(r.claim?.id, r.defenders?.resolved);
  for (const c of claimsDoc.claims ?? []) if (!keysByClaim.has(c.id)) add(c.id, c.defendedBy);
  return keysByClaim;
}

/**
 * Longest-processing-time-first over UNITS: claims that share a defender set
 * (directly, or through a claim that uses both) are one unit and land in one
 * shard, so each set's baseline is paid once. A unit weighs the sum of its
 * claims: their recorded cost when there is one, else their fault count at the
 * average cost per fault of those that have one (or the fault count alone with
 * no recording). Ties break by claim id, so the partition is a pure function of
 * its inputs.
 */
export function planShards(claimsDoc, shards, costs = new Map(), sets = new Map()) {
  if (!Number.isInteger(shards) || shards < 1) throw new RangeError('shards must be a positive integer');
  const claims = claimsDoc.claims ?? [];
  const known = claims.filter((c) => costs.has(c.id));
  const faultsKnown = known.reduce((a, c) => a + c.faults.length, 0);
  const perFault = faultsKnown > 0 ? known.reduce((a, c) => a + costs.get(c.id), 0) / faultsKnown : 1;
  const weight = (c) => (costs.has(c.id) ? costs.get(c.id) : c.faults.length * perFault);
  // Union-find over claims that share a defender set.
  const parent = new Map(claims.map((c) => [c.id, c.id]));
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  const firstOfKey = new Map();
  for (const c of claims) {
    for (const key of sets.get(c.id) ?? []) {
      if (firstOfKey.has(key)) { const a = find(c.id); const b = find(firstOfKey.get(key)); if (a !== b) parent.set(a < b ? b : a, a < b ? a : b); } else firstOfKey.set(key, c.id);
    }
  }
  const units = new Map();
  for (const c of claims) {
    const root = find(c.id);
    const u = units.get(root) ?? { ids: [], weight: 0, faults: 0 };
    u.ids.push(c.id);
    u.weight += weight(c);
    u.faults += c.faults.length;
    units.set(root, u);
  }
  const order = [...units.values()].sort((a, b) => b.weight - a.weight || (a.ids.slice().sort()[0] < b.ids.slice().sort()[0] ? -1 : 1));
  const slices = Array.from({ length: shards }, () => ({ ids: [], weight: 0, faults: 0 }));
  for (const u of order) {
    const lightest = slices.reduce((m, s, i) => (s.weight < slices[m].weight ? i : m), 0);
    slices[lightest].ids.push(...u.ids);
    slices[lightest].weight += u.weight;
    slices[lightest].faults += u.faults;
  }
  return slices.map((s) => ({ ...s, ids: s.ids.sort() }));
}

/** The path of the committed map of what each claim costs the full probe (refresh-probe-costs.mjs writes it). */
export const PROBE_COSTS_FILE = join(import.meta.dirname, '..', '..', 'testguard.probe-costs.json');

/** The plan's inputs from the committed map: claim id -> cost in normalized ms, and claim id -> the defender sets it is measured with. */
export function costsFromMap(map) {
  const costs = new Map();
  const sets = new Map();
  for (const [id, entry] of Object.entries(map?.claims ?? {})) {
    if (typeof entry?.ms === 'number') costs.set(id, entry.ms);
    if (entry?.sets?.length) sets.set(id, new Set(entry.sets.map((files) => [...files].sort().join('\n'))));
  }
  return { costs, sets };
}

const SUMMED = (a, b) => (typeof a === 'number' && typeof b === 'number' ? a + b : a ?? b);

/**
 * One evidence document from the shards'. Returns `{ doc, problems }`; a document
 * is returned only when there are no problems. Every declared fault appears
 * exactly once, none that the claims do not declare, and the shards probed one
 * commit. `run.measurements` is summed: the merged `elapsedMs` is total compute,
 * which is what the cost ceiling is on.
 */
export function mergeShards(claimsDoc, shardDocs) {
  const problems = [];
  const declared = [];
  for (const c of claimsDoc.claims ?? []) for (const f of c.faults ?? []) declared.push(key(c.id, f.id));
  const seen = new Map();
  for (const [i, doc] of shardDocs.entries()) {
    for (const r of doc.records ?? []) {
      const k = key(r.claim?.id, r.subject?.id);
      if (seen.has(k)) problems.push(`${k} appears in shard ${seen.get(k).shard} and shard ${i}`);
      else seen.set(k, { shard: i, record: r });
    }
  }
  const want = new Set(declared);
  const missing = declared.filter((k) => !seen.has(k));
  const extra = [...seen.keys()].filter((k) => !want.has(k));
  if (missing.length) problems.push(`${missing.length} declared fault(s) in no shard, first: ${missing[0]}`);
  if (extra.length) problems.push(`${extra.length} fault(s) the claims do not declare, first: ${extra[0]}`);
  const heads = new Set(shardDocs.map((d) => d.run?.repo?.head));
  if (heads.size > 1) problems.push(`the shards probed different commits: ${[...heads].join(', ')}`);
  for (const [i, d] of shardDocs.entries()) {
    if (d.run?.provisional === true) problems.push(`shard ${i} is provisional`);
    if (d.run?.budget?.exhausted === true) problems.push(`shard ${i} ran out of its command budget`);
  }
  if (shardDocs.length === 0) problems.push('no shard evidence');
  if (problems.length) return { problems };
  const first = shardDocs[0];
  const measurements = {};
  for (const d of shardDocs) for (const [k, v] of Object.entries(d.run?.measurements ?? {})) measurements[k] = SUMMED(measurements[k], v);
  const reuse = shardDocs.reduce((a, d) => ({ reused: a.reused + (d.run?.reuse?.reused ?? 0), measured: a.measured + (d.run?.reuse?.measured ?? 0) }), { reused: 0, measured: 0 });
  const records = declared.map((k) => seen.get(k).record);
  const starts = shardDocs.map((d) => d.run?.startedAt).filter(Boolean).sort();
  const ends = shardDocs.map((d) => d.run?.finishedAt).filter(Boolean).sort();
  const run = { ...first.run, startedAt: starts[0], ...(ends.length ? { finishedAt: ends[ends.length - 1] } : {}), measurements, ...(first.run?.reuse ? { reuse } : {}) };
  // `origins` summarizes the records and the validator recomputes it from them.
  return { problems, doc: { ...first, run, records, origins: recordedOriginSummary(records) } };
}

/** Verdicts the two documents disagree on, over the faults both carry. */
export function compareVerdicts(a, b) {
  const map = (d) => new Map((d.records ?? []).map((r) => [key(r.claim?.id, r.subject?.id), r.verdict]));
  const ma = map(a);
  const mb = map(b);
  const shared = [...ma.keys()].filter((k) => mb.has(k));
  return { shared: shared.length, onlyA: ma.size - shared.length, onlyB: mb.size - shared.length, differ: shared.filter((k) => ma.get(k) !== mb.get(k)).map((k) => `${k}: ${ma.get(k)} vs ${mb.get(k)}`) };
}

/** `<dir>/<shard>/evidence.json` for every shard directory, in name order. */
export function shardEvidencePaths(dir) {
  return readdirSync(dir).sort().map((n) => join(dir, n)).filter((p) => statSync(p).isDirectory() && existsSync(join(p, 'evidence.json'))).map((p) => join(p, 'evidence.json'));
}

/** The number of shards of the full self-probe: `sharded.shards` of the cost budget, the one place it is written. */
export function shardCount(budgetPath = join(import.meta.dirname, '..', '..', 'testguard.cost-budget.json')) {
  return readJson(budgetPath).sharded?.shards;
}

export async function main(argv, env = process.env) {
  const [command, ...rest] = argv;
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { shards: { type: 'string' }, claims: { type: 'string', default: 'testguard.claims.json' }, 'weights-from': { type: 'string' }, costs: { type: 'string' }, dir: { type: 'string' }, out: { type: 'string' } } });
  if (command === 'plan') {
    // The shard count lives in testguard.cost-budget.json (`sharded.shards`) and nowhere else; --shards overrides it for a one-off plan.
    const n = values.shards === undefined ? shardCount() : Number(values.shards);
    if (!Number.isInteger(n) || n < 1) { console.error('usage: shard-probe.mjs plan [--shards <n>] [--claims <file>] [--costs <map> | --weights-from <evidence>] (default: sharded.shards of testguard.cost-budget.json)'); return 2; }
    const claimsDoc = readJson(resolve(values.claims));
    let costs = new Map();
    let sets;
    let basis = 'fault count';
    // A file that is NOT THERE plans by fault count (a first run, a fork). A file that is there and cannot be read stops the plan: a
    // broken map must never turn into a quiet, worse split.
    const unreadable = (what, file, why) => { console.error(`::error::shard plan: ${what} ${file} exists but cannot be used (${why}); fix it or refresh it with refresh-probe-costs.mjs`); return 1; };
    if (values['weights-from']) {
      // One evidence document (a one-off plan from a given run).
      const file = resolve(values['weights-from']);
      if (existsSync(file)) {
        let evidence;
        try { evidence = readJson(file); } catch (e) { return unreadable('evidence', values['weights-from'], e.message); }
        if (!Array.isArray(evidence?.records)) return unreadable('evidence', values['weights-from'], 'no records');
        costs = recordedCosts(evidence); sets = defenderSets(claimsDoc, evidence); basis = `recorded cost of ${costs.size} claims in ${values['weights-from']}`;
      }
    } else {
      const file = values.costs ? resolve(values.costs) : PROBE_COSTS_FILE;
      if (existsSync(file)) {
        let map;
        try { map = readJson(file); } catch (e) { return unreadable('the cost map', values.costs ?? 'testguard.probe-costs.json', e.message); }
        if (!map || typeof map.claims !== 'object' || map.claims === null || Array.isArray(map.claims)) return unreadable('the cost map', values.costs ?? 'testguard.probe-costs.json', 'no claims object');
        const declared = new Set(claimsDoc.claims.map((c) => c.id));
        const from = costsFromMap(map);
        costs = new Map([...from.costs].filter(([id]) => declared.has(id)));
        sets = from.sets;
        if (costs.size > 0) basis = `committed cost map of ${costs.size} claims, evidence of ${map.evidenceAt}`;
        for (const p of mapHealth(map, claimsDoc)) console.error(`::warning::probe cost map: ${p}`);
      }
    }
    const slices = planShards(claimsDoc, n, costs, sets ?? defenderSets(claimsDoc));
    console.log(`shard plan (${basis}): ${slices.map((s, i) => `#${i} ${s.ids.length} claims/${s.faults} faults/${Math.round(s.weight / 1000)}s`).join('; ')}`);
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `shards=${JSON.stringify(slices.map((s) => s.ids.join(',')))}\nindexes=${JSON.stringify(slices.map((_, i) => i))}\n`);
    return 0;
  }
  if (command === 'merge') {
    if (!values.dir || !values.out) { console.error('usage: shard-probe.mjs merge --dir <dir> --out <file> [--claims <file>]'); return 2; }
    const docs = shardEvidencePaths(resolve(values.dir)).map(readJson);
    const { problems, doc } = mergeShards(readJson(resolve(values.claims)), docs);
    if (problems.length) {
      for (const p of problems) console.error(`::error::sharded probe not merged: ${p}`);
      return 1;
    }
    const { writeSpecDoc } = await import('../../src/evidence/writer.mjs');
    writeSpecDoc('evidence', resolve(values.out), doc);
    console.log(`merged ${docs.length} shards into ${values.out}: ${doc.records.length} faults, each exactly once`);
    return 0;
  }
  if (command === 'compare') {
    const [a, b] = positionals;
    if (!a || !b) { console.error('usage: shard-probe.mjs compare <a.json> <b.json>'); return 2; }
    const r = compareVerdicts(readJson(a), readJson(b));
    console.log(`verdicts: ${r.shared} shared, ${r.onlyA} only in the first, ${r.onlyB} only in the second, ${r.differ.length} differ`);
    for (const d of r.differ) console.error(`::error::${d}`);
    return r.differ.length || r.shared === 0 ? 1 : 0;
  }
  console.error('usage: shard-probe.mjs plan|merge|compare ...');
  return 2;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exit(await main(process.argv.slice(2)));
