#!/usr/bin/env node
/**
 * Picks the runs of main whose measurements refresh a cost map, for .github/workflows/refresh-costs.yml.
 *
 *   node .github/scripts/pick-runs.mjs --kind selfprobe|unit [--workflow ci.yml] [--branch main] [--count 5] [--min 3]
 *
 * Prints one run id per line, newest first: the last `count` SUCCESSFUL runs that still hold every artifact the refresh reads
 * (selfprobe: `selfprobe-shard-0..N-1`, N = sharded.shards of testguard.cost-budget.json; unit: `shard-report-<node>-<shard>` for
 * every Node leg and shard). A run with an expired or missing artifact is skipped, never half-used. Fewer than `min` usable runs
 * stops with an error that says how many were found: a map taken from fewer is one run's noise, so nothing is changed.
 *
 * With `--if-healthy`, fewer than `min` usable runs is not a failure while the committed map is still fit to plan from (the weekly
 * job would otherwise be a known red until enough runs exist): it prints a `::notice::`, prints no run id and exits 0, and the
 * workflow ends the job there with no change. When the committed map is also unhealthy (a gone claim or file, too many unmapped,
 * evidence past 30 days, not normalized) it still fails, naming the problems.
 */
import { execFileSync } from 'node:child_process';
import { mapHealth as probeMapHealth } from './probe-costs.mjs';
import { mapHealth as unitMapHealth } from '../../test/helpers/shard-plan.mjs';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const UNIT_NODES = [20, 22, 24];
export const UNIT_SHARDS = [1, 2, 3];

/** The artifact names a run must hold for a kind of refresh. */
export function requiredArtifacts(kind, budget) {
  if (kind === 'selfprobe') return Array.from({ length: budget.sharded.shards }, (_, i) => `selfprobe-shard-${i}`);
  if (kind === 'unit') return UNIT_NODES.flatMap((n) => UNIT_SHARDS.map((s) => `shard-report-${n}-${s}`));
  throw new Error(`unknown kind ${kind}: selfprobe or unit`);
}

/**
 * Pure: `runs` newest first ({ id, conclusion }), `artifactsByRun[id]` ({ name, expired }); the ids of the first `count` runs that
 * succeeded and hold every required artifact unexpired. Throws when there are fewer than `min`.
 */
export function pickRuns({ runs, artifactsByRun, required, count = 5, min = 3 }) {
  const usable = [];
  for (const run of runs) {
    if (run.conclusion !== 'success') continue;
    const live = new Set((artifactsByRun[run.id] ?? []).filter((a) => a.expired === false).map((a) => a.name));
    if (required.every((name) => live.has(name))) usable.push(run.id);
    if (usable.length === count) break;
  }
  if (usable.length < min) throw Object.assign(new Error(`only ${usable.length} usable run(s) of ${runs.length} listed hold all ${required.length} artifacts (${required[0]} ...); the map is the median over at least ${min}, so nothing was changed`), { short: true, usable: usable.length });
  return usable;
}

/** Pure: what to do with fewer than `min` usable runs: `ok` (a notice, no change) while the committed map has no problems, else `fail`. */
export function shortOutcome({ error, problems, ifHealthy }) {
  if (ifHealthy && problems.length === 0) return { exit: 0, notice: `${error.message.replace(', so nothing was changed', '')}; the committed map is still healthy, so this run changes nothing and ends here` };
  return { exit: 1, error: problems.length ? `${error.message}; and the committed map is not healthy: ${problems.join('; ')}` : error.message };
}

/** The problems of the committed map of a kind (empty: fit to plan from). */
export function committedProblems(kind) {
  const read = (f) => JSON.parse(readFileSync(resolve(ROOT, f), 'utf8'));
  if (kind === 'selfprobe') return probeMapHealth(read('testguard.probe-costs.json'), read('testguard.claims.json'));
  const files = execFileSync('git', ['ls-files', '-z', '--', 'test/*.test.mjs', 'spec/*.test.mjs'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean).sort();
  return unitMapHealth(files, read('test/shard-costs.json')).problems;
}

const gh = (args) => JSON.parse(execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 1 << 26 }));

export function main(argv) {
  const { values } = parseArgs({ args: argv, options: { kind: { type: 'string' }, workflow: { type: 'string', default: 'ci.yml' }, branch: { type: 'string', default: 'main' }, count: { type: 'string', default: '5' }, min: { type: 'string', default: '3' }, 'if-healthy': { type: 'boolean' } } });
  const repo = process.env.GITHUB_REPOSITORY;
  if (!repo || !values.kind) { console.error('usage: pick-runs.mjs --kind selfprobe|unit [--workflow ci.yml] [--branch main] [--count 5] [--min 3] [--if-healthy] (GITHUB_REPOSITORY must be set)'); return 2; }
  const budget = JSON.parse(readFileSync(resolve(ROOT, 'testguard.cost-budget.json'), 'utf8'));
  const required = requiredArtifacts(values.kind, budget);
  // The newest 15 successful runs: enough for 5 usable ones when a few have expired artifacts, and 15 calls to the artifacts API.
  const runs = gh(['run', 'list', '-R', repo, '--workflow', values.workflow, '--branch', values.branch, '--status', 'success', '--limit', '15', '--json', 'databaseId,conclusion']).map((r) => ({ id: r.databaseId, conclusion: r.conclusion }));
  const artifactsByRun = Object.fromEntries(runs.map((run) => [run.id, gh(['api', `repos/${repo}/actions/runs/${run.id}/artifacts?per_page=100`, '--jq', '[.artifacts[] | {name, expired}]'])]));
  let picked;
  try { picked = pickRuns({ runs, artifactsByRun, required, count: Number(values.count), min: Number(values.min) }); } catch (e) {
    if (!e.short) throw e;
    const out = shortOutcome({ error: e, problems: committedProblems(values.kind), ifHealthy: values['if-healthy'] });
    if (out.exit === 0) { console.error(`::notice::${out.notice}`); return 0; }
    throw new Error(out.error);
  }
  console.log(picked.join('\n'));
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exit(main(process.argv.slice(2))); } catch (e) { console.error(`::error::${e.message}`); process.exit(1); }
}
