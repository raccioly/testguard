import { realpathSync as fsRealpathSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { headSha, isDirty, repoRoot as gitRoot } from '../git.mjs';
import { BudgetExhaustedError } from '../command-budget.mjs';
import { sha256 } from '../util/hash.mjs';
import { recordedOriginSummary } from '../../spec/lib/origins.mjs';
import { recordedContention } from './contention.mjs';
import { PreconditionError } from './worktree.mjs';
import { UsageError } from './precondition-error.mjs';
import { budgetSummary, completeRecords, notReachedRecord } from './partial-budget.mjs';
import { defenderSelection } from './attribution.mjs';
import { isBailedWeakKill } from './kill-kind.mjs';
import { sameTypecheck } from './typecheck.mjs';

function realpathSafe(p) {
  try { return fsRealpathSync(p); } catch { return p; }
}

export function safeInputs(projectDir, fault, defenders, extra = {}) {
  const h = (f) => {
    try { return sha256(requireReadFile(join(projectDir, f))); } catch { return sha256(''); }
  };
  return { targetHash: h(fault.file), defenderHashes: Object.fromEntries(defenders.map((f) => [f, h(f)])), ...extra };
}

import { readFileSync } from 'node:fs';
function requireReadFile(p) { return readFileSync(p); }

/** Validate and order a partial claim selection without losing caller order. */
export function selectClaims(claims, only) {
  if (!only) return claims;
  if (only.length === 0) throw new UsageError('--claim must name at least one claim id');
  const byId = new Map(claims.map((claim) => [claim.id, claim]));
  const unknown = only.filter((id) => !byId.has(id));
  if (unknown.length) throw new PreconditionError(`--claim: unknown claim id(s) ${unknown.join(', ')}`, 'claim-unknown');
  return only.map((id) => byId.get(id));
}

export function sameFaultWorkers(previous = 1, current = 1, { serialRequested: askedSerial = false } = {}) {
  if (previous === 1) return true;
  return !(current === 1 && askedSerial);
}

export function sameWorkerPolicy(previousRun, { workers = 1, serial = workers === 1, runnerCommand, faultWorkers = 1, serialRequested: askedSerial = false } = {}) {
  if (!sameFaultWorkers(previousRun?.faultWorkers, faultWorkers, { serialRequested: askedSerial })) return false;
  if (runnerCommand) return previousRun?.workers === undefined && !previousRun?.serial;
  return previousRun?.workers === (serial ? 1 : workers) && Boolean(previousRun?.serial) === serial;
}

export const sameBail = (previousRun, bail = false) => Boolean(previousRun?.bail) === Boolean(bail);
export const sameWarm = (previousRun, warm = false) => Boolean(previousRun?.warmRunner) === Boolean(warm);
export const sameEscalationScope = (previousRun, wholeSuite = false) => (previousRun?.escalationScope === 'whole-suite') === Boolean(wholeSuite);
export const bailsProbeRuns = ({ bail = true, runnerCommand } = {}) => bail === true && !runnerCommand;

export function runnerRecord(name, version, source) {
  return { name, ...(version ? { version } : {}), ...(source ? { source } : {}) };
}

export function customCommandRunner(commandTemplate, reportFormat) {
  return { name: 'custom-command', commandHash: sha256(JSON.stringify(commandTemplate)), ...(reportFormat === 'junit' ? { reportFormat } : {}) };
}

export function commandUniverse(nativeTests, declaredDefenders, matchedTests = []) {
  return [...new Set([...nativeTests, ...declaredDefenders, ...matchedTests])].sort();
}

export function sameRunner(previousRun, current) {
  const recorded = previousRun?.runner;
  if (!recorded) return false;
  return recorded.name === current.name && recorded.version === current.version && recorded.source === current.source
    && recorded.commandHash === current.commandHash && recorded.reportFormat === current.reportFormat;
}

export function reusableRun(previous, { confirmRuns, workers, serial, runnerCommand, runner, instrument, typecheck, faultWorkers = 1, serialRequested: askedSerial = false, bail = false, warm = false, wholeSuite = false }) {
  return Boolean(previous)
    && previous.run.confirmRuns === confirmRuns
    && sameBail(previous.run, bail)
    && sameWarm(previous.run, warm)
    && sameEscalationScope(previous.run, wholeSuite)
    && sameWorkerPolicy(previous.run, { workers, serial, runnerCommand, faultWorkers, serialRequested: askedSerial })
    && sameRunner(previous.run, runner)
    && previous.tool?.version === instrument.toolVersion
    && previous.run.instrument?.toolVersion === instrument.toolVersion
    && previous.run.instrument?.digest === instrument.digest
    && sameTypecheck(previous.run.typecheck, typecheck);
}

export function carryRefusal(previous, policy) {
  if (!previous) return 'there is no canonical evidence';
  const { confirmRuns, workers, serial, runnerCommand, runner, instrument, typecheck, faultWorkers = 1, serialRequested: asked = false, bail = false, warm = false, wholeSuite = false } = policy;
  const measuredBy = previous.run.instrument?.toolVersion ?? previous.tool?.version ?? 'an unknown version';
  if (previous.tool?.version !== instrument.toolVersion || previous.run.instrument?.toolVersion !== instrument.toolVersion) return `it was measured by TestGuard ${measuredBy} and this is ${instrument.toolVersion}`;
  if (previous.run.instrument?.digest !== instrument.digest) return 'the resolver or runner configuration changed since it was measured';
  if (previous.run.confirmRuns !== confirmRuns) return `it was measured with --confirm ${previous.run.confirmRuns}, this run with --confirm ${confirmRuns}`;
  if (!sameBail(previous.run, bail)) return previous.run.bail ? 'its probe runs stopped at the first failing test and this run asked for --no-bail' : 'its probe runs ran every test (--no-bail, or a TestGuard without bail) and this run stops at the first failing test';
  if (!sameWarm(previous.run, warm)) return previous.run.warmRunner ? 'its runs were served by a warm vitest process and this run asked for fresh processes only' : 'its runs were all fresh processes and this run asked for --warm-runner';
  if (!sameEscalationScope(previous.run, wholeSuite)) return previous.run.escalationScope === 'whole-suite' ? 'its escalation ran the whole suite and this run scopes escalation to the tests that can reach the fault' : 'its escalation was scoped to the tests that can reach the fault and this run asked for --whole-suite-escalation';
  if (!sameWorkerPolicy(previous.run, { workers, serial, runnerCommand, faultWorkers, serialRequested: asked })) return 'it was measured under another worker or fault-worker policy';
  if (!sameRunner(previous.run, runner)) return 'it was measured with another test runner';
  if (!sameTypecheck(previous.run.typecheck, typecheck)) return previous.run.typecheck && typecheck && previous.run.typecheck.commandHash === typecheck.commandHash && previous.run.typecheck.version === typecheck.version ? 'the type-checked program changed since it was measured (run.typecheck.programDigest)' : 'it was measured with a different --typecheck';
  return undefined;
}

export function reuseSummary(records) {
  const reused = records.filter((record) => record.reusedFrom).length;
  return { reused, measured: records.length - reused };
}

export function priorRecords(previous, policy) {
  const docs = (Array.isArray(previous) ? previous : [previous]).filter((doc) => reusableRun(doc, policy));
  docs.sort((a, b) => String(a.run.finishedAt ?? '').localeCompare(String(b.run.finishedAt ?? '')));
  const map = new Map();
  for (const doc of docs) for (const record of doc.records) map.set(`${record.claim.id}/${record.subject.id}`, { record, runId: doc.run.id, typecheck: doc.run.typecheck });
  return map;
}

export const runId = (startedAt) => `run-${startedAt.replace(/[-:.]/g, '').slice(0, 18)}`;

export function fanOutPolicy({ faultWorkersSource, cpus } = {}) {
  if (!faultWorkersSource) return {};
  return { faultWorkersSource, ...(faultWorkersSource === 'auto' && cpus !== undefined ? { cpus } : {}) };
}

export function watchConfigFile(watched, { root, projectDir, configFile }) {
  if (configFile === undefined) return undefined;
  const path = relative(root, join(projectDir, configFile));
  watched.add(path);
  return path;
}

export function ignoredDirtyFiles(dirty, configPath) {
  return { configApplied: configPath !== undefined && dirty.includes(configPath), ignored: dirty.filter((path) => path !== configPath) };
}

export const serialRequested = (faultWorkers, source) => faultWorkers === 1 && ['serial', 'flag', 'env', 'config'].includes(source);

export function partialDocument(options, ctx) {
  const { claims, only, ref = 'HEAD', confirmRuns = 3, workers = 1, serial = workers === 1, faultWorkers = 1, runnerCommand, onProgress = () => {}, commandBudget, toolVersion = '0.0.0' } = options;
  const projectDir = realpathSafe(resolve(options.projectDir));
  const faults = selectClaims(claims.claims, only).flatMap((claim) => claim.faults.map((fault) => ({ claim, fault })));
  const records = completeRecords(faults, ctx.settled, ({ claim, fault }) => notReachedRecord({ claim, fault, inputs: safeInputs(projectDir, fault, []), limitMs: commandBudget.limitMs }));
  for (const record of records.slice(ctx.records.length)) onProgress(record);
  const head = ctx.head ?? headSha(gitRoot(projectDir), ref);
  const { measurements, runnerClock } = ctx;
  measurements.runnerMs = runnerClock.totalMs;
  measurements.elapsedMs = performance.now() - ctx.measuredStart;
  measurements.overheadMs = measurements.elapsedMs - measurements.runnerMs;
  return {
    schemaVersion: 1,
    tool: { name: 'testguard', version: toolVersion },
    run: {
      id: runId(ctx.startedAt),
      startedAt: ctx.startedAt,
      finishedAt: new Date().toISOString(),
      repo: { head, dirty: isDirty(gitRoot(projectDir)), ...(ctx.snapshot ? { snapshot: ctx.snapshot } : {}), ...(ctx.ignoredDirty?.length ? { ignoredDirty: ctx.ignoredDirty } : {}) },
      ...(ctx.recordedRunner ? { runner: ctx.recordedRunner } : {}),
      ...(ctx.instrument ? { instrument: ctx.instrument } : {}),
      reuse: reuseSummary(records),
      ...(ctx.runnersUsed?.size > 1 ? { runners: [...ctx.runnersUsed].map(([n, v]) => ({ name: n, ...(v ? { version: v } : {}) })) } : {}),
      confirmRuns,
      measurements,
      ...(!runnerCommand ? { workers: serial ? 1 : workers } : {}),
      ...(serial && !runnerCommand ? { serial: true } : {}),
      ...((ctx.faultWorkers ?? faultWorkers) > 1 ? { faultWorkers: ctx.faultWorkers ?? faultWorkers } : {}),
      ...fanOutPolicy(options),
      ...(ctx.contention?.detected ? { contention: recordedContention(ctx.contention) } : {}),
      ...(confirmRuns < 3 ? { provisional: true } : {}),
      ...(bailsProbeRuns(options) ? { bail: true } : {}),
      ...(ctx.warmRunner ? { warmRunner: true } : {}),
      ...(ctx.wholeSuiteEscalation ? { escalationScope: 'whole-suite' } : {}),
      mode: ctx.mode ?? options.mode ?? 'worktree',
      budget: budgetSummary(commandBudget.limitMs, records),
    },
    records,
    origins: recordedOriginSummary(records),
  };
}

export const isEligibleForReuse = (prior, { claim, inputs, resolved, contentHash }) => {
  // Re-export convenience wrapper used by preflight
  return Boolean(prior) && !isBailedWeakKill(prior) && inputs && claim && resolved && contentHash;
};
export { BudgetExhaustedError, defenderSelection };
