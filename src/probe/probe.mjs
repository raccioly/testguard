import { resetInterpreterCache } from './runners/python.mjs';
import { assertNotCancelled } from './runners/lifecycle.mjs';
import { performance } from 'node:perf_hooks';
import { readFileSync, realpathSync as fsRealpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { availableParallelism } from 'node:os';
import { gitRaw, headSha, isDirty, repoRoot as gitRoot } from '../git.mjs';
import { withScratchBase } from '../scratch-dir.mjs';
import { createScratch, inPlace, installsChangedSince, installsFingerprint, PreconditionError, writeBoundary } from './worktree.mjs';
import { UsageError } from './precondition-error.mjs';
import { BudgetExhaustedError } from '../command-budget.mjs';
import { createPhases } from './phases.mjs';
import { createInventory } from '../util/glob.mjs';
import { createNativeDiscovery } from './native-discovery.mjs';
import { DISCOVERY_TIMEOUT_MS } from './runners/discovery.mjs';
import { classifyDefenders } from './mocks.mjs';
import { probeContention, contentionWarning, fanOutWarning, annotateTimeout, recordedContention } from './contention.mjs';
import { resolveDefenders, parseCommandTemplate, bareReporterHint, BUDGET_GRACE_MS } from './runners/shared.mjs';
import { selectRunner, runnerUnresolvableMessage, RUNNERS, OWNED_RUNNERS, partitionByRunner, mergeRuns, runnerLabel, runnerFor } from './runners/index.mjs';
import { discoverDefendersDetailed } from './discover.mjs';
import { blastRadius, projectImportResolver, unreadableAliasConfigs } from './rank.mjs';
import { processOf, warmApplies, warmRunAllowed } from './warm-policy.mjs';
import { createWarmSession } from './runners/vitest-warm.mjs';
import { defenderSelection } from './attribution.mjs';
import { recordedOriginSummary } from '../../spec/lib/origins.mjs';
import { collectOwnedManifests, hashNativeTestUniverse, hashCustomCommandUniverse } from './universe.mjs';
import { reusableListings, reuseFrom, fileReader } from './discovery-reuse.mjs';
import { matchTestGlobs } from './test-globs.mjs';
import { createDependencyHasher, instrumentOf } from './dependencies.mjs';
import { createTypechecker } from './typecheck.mjs';
import { withCommandWorkers, withWorker } from './worker-env.mjs';
import { resetCleanTree, selectCleanCarryTree, treeState } from './tree-reuse.mjs';
import { applySharedExternalState, contentionRoundDown, createBusyClock, orderedEmitter, parseFaultWorkers, singleFlight } from './fan-out.mjs';
import { checkDirtyWorktree, hashDiscoveryDependencies, prePlanFault, planFault } from './preflight.mjs';
import { checkProvenance, discoveryIndeterminateRecord, errorRecord } from './measure-fault.mjs';
import { runCarry, runScheduledProbes } from './scheduler.mjs';
import {
  bailsProbeRuns, carryRefusal, commandUniverse, customCommandRunner, fanOutPolicy,
  ignoredDirtyFiles, partialDocument, priorRecords, reusableRun, reuseSummary,
  runId, runnerRecord, safeInputs, sameBail, sameEscalationScope, sameFaultWorkers,
  sameRunner, sameWarm, sameWorkerPolicy, selectClaims, serialRequested, watchConfigFile,
} from './reuse-policy.mjs';

export {
  bailsProbeRuns, carryRefusal, checkProvenance, commandUniverse, customCommandRunner,
  discoveryIndeterminateRecord, errorRecord, fanOutPolicy, ignoredDirtyFiles, priorRecords,
  reusableRun, reuseSummary, runId, runnerRecord, sameBail, sameEscalationScope,
  sameFaultWorkers, sameRunner, sameWarm, sameWorkerPolicy, selectClaims, serialRequested,
  watchConfigFile,
};

function realpathSync(p) {
  try { return fsRealpathSync(p); } catch { return p; }
}

function readRunnerVersion(projectDir, name = 'vitest') {
  try {
    return JSON.parse(readFileSync(createRequire(join(projectDir, 'noop.js')).resolve(`${name}/package.json`), 'utf8')).version;
  } catch {
    return undefined;
  }
}

export const probe = (options) => withScratchBase(options.scratchBase, () => withCommandWorkers(() => probeBudgeted(options)));

async function probeBudgeted(options) {
  const { partialOnBudget = false, commandBudget } = options;
  const ctx = { settled: new Map(), records: [], measurements: { elapsedMs: 0, runnerMs: 0, overheadMs: 0, runnerInvocations: 0, reuseBaselineRuns: 0 }, measuredStart: performance.now(), startedAt: new Date().toISOString(), runnerClock: createBusyClock(() => performance.now()) };
  if (!partialOnBudget) return measureProbe(options, ctx);
  if (!commandBudget) throw new UsageError('--partial-on-budget needs a command budget: pass --command-budget <ms>');
  let document;
  try {
    document = await measureProbe(options, ctx);
  } catch (error) {
    if (!(error instanceof BudgetExhaustedError)) throw error;
    return partialDocument(options, ctx);
  }
  document.run.budget = budgetSummaryCompat(commandBudget.limitMs, document.records);
  return document;
}

import { budgetSummary as budgetSummaryCompat } from './partial-budget.mjs';

async function measureProbe({
  projectDir, claims, confirmRuns = 3, mode = 'worktree', ref = 'HEAD', refExplicit = false,
  ignoreDirty = false, workers = 1, serial = workers === 1, faultWorkers = 1, faultWorkersSource,
  cpus, onWarn = () => {}, budgetMs = 120_000, commandBudget, runnerCommand, reportFormat,
  testGlobs = [], runnerName = 'auto', nodeModules, python, only, includeDirty = false,
  onStage = () => {}, onPhase = () => {}, escalate = true, scratchBase, toolVersion = '0.0.0',
  previous, carry, onProgress = () => {}, typecheck, configFile, bail = true, warmRunner = 'auto',
  wholeSuiteEscalation = false, requireAssertionKill = false,
}, ctx) {
  if (!Number.isSafeInteger(workers) || workers < 1) throw new UsageError('workers must be a positive safe integer');
  if (parseFaultWorkers(faultWorkers) !== faultWorkers) throw new UsageError('fault workers must be a positive safe integer');
  if (mode === 'in-place' && faultWorkers > 1) throw new UsageError('--fault-workers above 1 needs one scratch worktree per fault in flight; drop --in-place');
  if (mode === 'in-place' && ref !== 'HEAD') throw new UsageError('--ref needs a scratch worktree; drop --in-place');
  if (includeDirty && mode !== 'worktree') throw new UsageError('--include-dirty applies to worktree mode; drop --in-place');
  if (includeDirty && ref !== 'HEAD') throw new UsageError('--include-dirty snapshots the working tree; it cannot be combined with --ref');

  resetInterpreterCache();
  const phases = createPhases(onPhase);
  const { measuredStart, startedAt, measurements, runnerClock } = ctx;
  const bailProbes = bailsProbeRuns({ bail, runnerCommand });
  ctx.wholeSuiteEscalation = wholeSuiteEscalation === true;
  if (bailProbes) measurements.bailReruns = 0;
  const onBailRerun = () => { measurements.bailReruns += 1; };

  const timedRun = async (runner, opts) => {
    assertNotCancelled();
    runnerClock.start();
    measurements.runnerInvocations++;
    try {
      if (measurements.runnerInvocations === 1) phases.mark('to-first-runner', performance.now() - measuredStart);
      const result = await (measurements.runnerInvocations === 1 ? phases.time('first-runner', () => runner.run(opts)) : runner.run(opts));
      if (result.run?.outcome === 'timeout') annotateTimeout(result, { contention: probeContention(), onWarn, graceMs: BUDGET_GRACE_MS });
      return result;
    } finally { runnerClock.stop(); }
  };

  commandBudget?.assertOpen();
  projectDir = realpathSync(resolve(projectDir));
  const root = gitRoot(projectDir);
  const boundary = writeBoundary({ repoRoot: root, nodeModules });
  const installsBefore = mode === 'worktree' && boundary.nodeModulesWritable !== undefined ? installsFingerprint({ repoRoot: root, projectDir, nodeModules }) : null;
  const head = headSha(root, ref);
  ctx.head = head;
  if (!head) {
    if (ref === 'HEAD') throw new PreconditionError('repository has no commits; every verdict is tied to a commit', 'no-commits');
    throw new PreconditionError(`ref ${ref} does not resolve to a commit`, 'ref-unresolved');
  }

  const scopedClaims = selectClaims(claims.claims, only);
  const targets = [...new Set(scopedClaims.flatMap((c) => c.faults.map((f) => relative(root, join(projectDir, f.file)))))];
  if (mode === 'in-place' && isDirty(root, targets)) {
    throw new PreconditionError(`uncommitted changes in fault target files (${targets.join(', ')}); commit or stash them, or drop --in-place. Only the files faults are applied to must be clean — test files may be dirty, which is what makes --in-place usable while writing tests.`, 'dirty-tree');
  }

  const { snapshot, ignoredDirty, workingListings, dirtyRecords } = await checkDirtyWorktree({
    mode, includeDirty, refExplicit, ignoreDirty, ref, head, root, projectDir, scopedClaims,
    targets, runnerCommand, runnerName, python, budgetMs, commandBudget, configFile, phases, onWarn, ctx,
  });

  const contention = probeContention();
  ctx.contention = contention;
  const roundedDown = contentionRoundDown({ faultWorkers, source: faultWorkersSource }, contention.busy);
  if (roundedDown !== faultWorkers) {
    onWarn(`other test runners are busy on the CPU, so the automatic fault-worker count drops from ${faultWorkers} to ${roundedDown}; pass --fault-workers <n> to choose it yourself.`);
    faultWorkers = roundedDown;
  }
  ctx.faultWorkers = faultWorkers;
  if (contention.busy) onWarn(contentionWarning(contention, { serial, workers, custom: Boolean(runnerCommand), faultWorkers }));
  const selfLoad = fanOutWarning({ faultWorkers, workers, serial: serial || Boolean(runnerCommand), cpus: availableParallelism() });
  if (selfLoad) onWarn(selfLoad);

  const iso = mode === 'worktree' ? phases.time('scratch-tree', () => createScratch({ repoRoot: root, projectDir, ref: snapshot ?? ref, scratchBase, nodeModules })) : inPlace({ repoRoot: root, projectDir });
  ctx.mode = iso.mode;
  const isoReal = realpathSync(iso.projectDir);
  const extraTrees = [];
  const warmSessions = new Map();
  const endSessionOf = (scratch) => { warmSessions.get(scratch)?.dispose(); warmSessions.delete(scratch); };
  const records = ctx.records;
  let runnerVersion, runnerSource, recordedRunner, warmOn = false, primaryManifest, instrument, typechecker;
  let runner = RUNNERS[runnerName === 'auto' ? 'vitest' : runnerName];
  const engines = new Map();
  const labelOf = (r) => runnerLabel(r, engines);
  const runnersUsed = new Map();
  ctx.runnersUsed = runnersUsed;

  let reusable;
  const reuseListing = () => {
    if (!workingListings) return undefined;
    reusable ??= reuseFrom(reusableListings({
      records: dirtyRecords, entries: workingListings, root, projectDir, scratchDir: iso.projectDir,
      read: fileReader(root, (path) => readFileSync(path, 'utf8')),
      committed: (path) => { try { return gitRaw(['show', `HEAD:${path}`], root); } catch { return null; } },
    }));
    return reusable;
  };

  try {
    const commandTemplate = runnerCommand ? parseCommandTemplate(runnerCommand) : undefined;
    if (!commandTemplate) {
      const sel = await phases.time('runner-discovery', () => selectRunner({ projectDir: iso.projectDir, sourceDir: projectDir, python, name: runnerName, budgetMs, budgetFor: () => commandBudget?.runBudget(budgetMs) ?? budgetMs, reuse: reuseListing() }));
      commandBudget?.assertOpen();
      if (sel.error) throw new PreconditionError(runnerUnresolvableMessage({ sel, mode }), 'runner-unresolvable');
      runner = sel.runner;
      runnerVersion = sel.version;
      runnerSource = sel.source;
      primaryManifest = sel.manifest;
      if (sel.engine) engines.set(sel.runner, sel.engine);
    }
    recordedRunner = commandTemplate ? customCommandRunner(commandTemplate, reportFormat) : runnerRecord(labelOf(runner), runnerVersion ?? readRunnerVersion(projectDir, runner.name), runnerSource);
    ctx.recordedRunner = recordedRunner;
    runnersUsed.set(recordedRunner.name, recordedRunner.version);
    warmOn = warmApplies({ requested: warmRunner, runnerName: runner.name, version: recordedRunner.version, source: recordedRunner.source, commandTemplate });
    ctx.warmRunner = warmOn;
    if (warmRunner === true && !warmOn) onWarn('--warm-runner serves only vitest 3 or later resolved from the project and no --runner-cmd; every run here is a fresh process.');
    if (warmOn) measurements.warmFallbacks = 0;

    const owned = OWNED_RUNNERS.filter((r) => r !== runner && !(r.name === 'python' && ['python', 'pytest', 'unittest'].includes(runner.name)));
    const fanOut = applySharedExternalState({ faultWorkers, source: faultWorkersSource }, [runner, ...owned]);
    if (fanOut.forced) {
      onWarn(`the ${runner.name} runner shares external state between runs, so faults are probed one at a time in one tree (--fault-workers ${fanOut.asked} is not used).`);
      faultWorkers = fanOut.faultWorkers;
      faultWorkersSource = fanOut.source;
      ctx.faultWorkers = faultWorkers;
    }

    let ownedChecked = new Map();
    let manifests = new Map(primaryManifest ? [[runner, primaryManifest]] : []);
    if (!commandTemplate) {
      try {
        ({ ownedChecked, manifests } = await phases.time('runner-discovery', () => collectOwnedManifests(runner, primaryManifest, {
          projectDir: iso.projectDir, sourceDir: projectDir, python, budgetMs,
          budgetFor: () => commandBudget?.runBudget(budgetMs) ?? budgetMs,
          assertOpen: () => commandBudget?.assertOpen(),
          reuse: reuseListing(),
        })));
      } catch (error) {
        if (error instanceof BudgetExhaustedError) throw error;
        throw new PreconditionError(`test discovery failed: ${error.message}`, 'discovery-failed');
      }
    }

    const ownedChecking = new Map();
    const ensureOwned = async (r, file) => {
      if (!ownedChecked.has(r)) {
        await singleFlight(ownedChecking, r, async () => {
          ownedChecked.set(r, await r.check({ projectDir: iso.projectDir, sourceDir: projectDir, python, budgetMs: commandBudget?.runBudget(budgetMs) ?? budgetMs, budgetFor: () => commandBudget?.runBudget(budgetMs) ?? budgetMs }));
          commandBudget?.assertOpen();
        });
      }
      const c = ownedChecked.get(r);
      if (!c.ok) throw new PreconditionError(`${file} is a ${r.name} test (${r.name === 'python' ? 'it is a .py file' : `it lives under ${r.name}'s testDir`}) but ${r.name} is not resolvable for the ${mode === 'worktree' ? 'scratch worktree' : 'project'} (${c.message}).`, 'defender-misrouted');
      if (c.engine) engines.set(r, c.engine);
      runnersUsed.set(labelOf(r), c.version);
    };

    const ownerByFile = new Map();
    if (!commandTemplate) {
      for (const file of manifests.get(runner)?.files ?? []) ownerByFile.set(file, runner);
      for (const [owner, manifest] of manifests) {
        if (owner === runner) continue;
        for (const file of manifest.files) {
          const previousOwner = ownerByFile.get(file);
          if (previousOwner && previousOwner !== runner && previousOwner !== owner) {
            throw new PreconditionError(`${file} was listed by both ${previousOwner.name} and ${owner.name}; TestGuard cannot choose which configured runner owns it.`, 'defender-ambiguous');
          }
          ownerByFile.set(file, owner);
        }
      }
    }

    let treeIndex;
    const treeInventory = () => (iso.mode === 'worktree' ? (treeIndex ??= createInventory(iso.projectDir)) : undefined);
    const declaredDefenders = () => claims.claims.flatMap((claim) => [claim, ...claim.faults].flatMap((x) => resolveDefenders(iso.projectDir, x.defendedBy ?? [], treeInventory())));
    const allTests = Object.freeze(commandTemplate
      ? commandUniverse([...runner.tests(iso.projectDir).filter((t) => !owned.some((r) => r.owns(iso.projectDir, t))), ...owned.flatMap((r) => r.tests(iso.projectDir))], declaredDefenders(), matchTestGlobs(iso.projectDir, testGlobs))
      : [...ownerByFile.keys()].sort());
    const testUniverseHash = commandTemplate
      ? hashCustomCommandUniverse(allTests, commandTemplate, runner.name, testGlobs, reportFormat)
      : hashNativeTestUniverse(manifests);

    const baselineCache = new Map();
    const discoveryHashCache = new Map();
    const nativeDiscovery = createNativeDiscovery({ runner: commandTemplate ? null : runner, projectDir: iso.projectDir, timeoutMs: Math.min(DISCOVERY_TIMEOUT_MS, budgetMs), onNote: onWarn });
    const dependencyHasher = createDependencyHasher(iso.projectDir, { cache: iso.mode === 'worktree' });
    const blastCache = new Map();
    const blastFor = (treeDir, file) => {
      if (iso.mode !== 'worktree') return blastRadius(treeDir, file);
      if (!blastCache.has(file)) blastCache.set(file, blastRadius(treeDir, file, treeDir === iso.projectDir ? treeInventory() : undefined));
      return blastCache.get(file);
    };
    const partitionConfigured = (files) => {
      if (commandTemplate) return partitionByRunner(iso.projectDir, files, runner);
      const groups = new Map([[runner, []]]);
      for (const file of files) {
        const owner = ownerByFile.get(file);
        if (!owner) throw new PreconditionError(`${file} is not in any resolved runner's configured test universe`, 'defender-outside-universe');
        if (!groups.has(owner)) groups.set(owner, []);
        groups.get(owner).push(file);
      }
      if (groups.get(runner).length === 0 && groups.size > 1) groups.delete(runner);
      return groups;
    };

    instrument = phases.time('instrument', () => instrumentOf(iso.projectDir, toolVersion));
    ctx.instrument = instrument;
    if (typecheck !== undefined) {
      typechecker = await phases.time('typecheck-baseline', () => createTypechecker({ projectDir: iso.projectDir, command: typecheck, budgetMs: commandBudget?.runBudget(budgetMs) ?? budgetMs, scratchBase }));
      commandBudget?.assertOpen();
    }

    const policy = {
      confirmRuns, workers, serial, runnerCommand, runner: recordedRunner, instrument, typecheck: typechecker?.spec,
      faultWorkers, serialRequested: serialRequested(faultWorkers, faultWorkersSource), bail: bailProbes, warm: warmOn, wholeSuite: wholeSuiteEscalation === true,
    };
    const prior = priorRecords(previous, policy);
    const controlCache = new Map();

    const runDefendersInTree = async (treeDir, files, targets = [], { bail: bailRun = false, warm: warmAsk } = {}) => {
      if (commandTemplate) {
        commandBudget?.assertOpen();
        const granted = commandBudget?.runBudget(budgetMs) ?? budgetMs;
        const result = await timedRun(runner, { projectDir: treeDir, sourceDir: projectDir, python, files, commandTemplate, reportFormat, budgetMs: granted, serial, workers, targets });
        commandBudget?.assertOpen();
        commandBudget?.assertNotCut(granted, budgetMs, result.timeouts);
        return result;
      }
      const groups = partitionConfigured(files);
      const parts = [];
      let fellBack = false;
      let warmGlobalSetup = false;
      for (const [r, group] of groups) {
        commandBudget?.assertOpen();
        if (r !== runner) await ensureOwned(r, group[0]);
        const attempt = async (warm) => {
          const granted = commandBudget?.runBudget(budgetMs) ?? budgetMs;
          const part = await timedRun(r, { projectDir: treeDir, sourceDir: projectDir, python, files: group, budgetMs: granted, serial, workers, targets, projects: manifests.get(r)?.projects, ...(bailRun ? { bail: true } : {}), ...(warm ? { warm } : {}) });
          commandBudget?.assertOpen();
          commandBudget?.assertNotCut(granted, budgetMs, part.timeouts);
          return part;
        };
        let part = await attempt(warmAsk && r === runner ? warmAsk : null);
        if (part.warmFailed) {
          fellBack = true;
          if (part.warmFailed === 'global-setup') warmGlobalSetup = true;
          if (!part.warmGated) measurements.warmFallbacks += 1;
          part = await attempt(null);
        }
        parts.push(part);
      }
      const merged = mergeRuns(parts);
      if (warmOn) merged.run.process = processOf(parts);
      if (fellBack) merged.warmFellBack = true;
      if (warmGlobalSetup) merged.warmGlobalSetup = true;
      return merged;
    };

    const sessionOf = (scratch) => {
      if (!warmSessions.has(scratch)) {
        let vitestDir;
        try { vitestDir = dirname(createRequire(join(scratch.projectDir, 'noop.js')).resolve('vitest/package.json')); } catch {}
        warmSessions.set(scratch, createWarmSession({ projectDir: scratch.projectDir, vitestDir }));
      }
      return warmSessions.get(scratch);
    };

    const treeContext = (scratch, worker = 0, { warm = true } = {}) => {
      const real = scratch === iso ? isoReal : realpathSync(scratch.projectDir);
      let treeResolver;
      const ctxTree = {
        iso: scratch,
        isoReal: real,
        worker,
        warmOk: warmOn && warm,
        escalationResolver: () => {
          if (scratch === iso) return dependencyHasher.resolver();
          return treeResolver ??= projectImportResolver(scratch.projectDir, { visible: dependencyHasher.visible() });
        },
        runDefenders: async (files, targets = [], opts) => {
          const res = await withWorker(worker, () => runDefendersInTree(scratch.projectDir, files, targets, opts?.warm ? { ...opts, warm: { session: sessionOf(scratch), target: opts.warm.target } } : opts));
          if (res.warmGlobalSetup) {
            ctxTree.warmOk = false;
            try { warmSessions.get(scratch)?.dispose(); } catch {}
            warmSessions.delete(scratch);
          }
          return res;
        },
        fatalEditFor: (file) => runnerFor(scratch.projectDir, file, runner).fatalEdit?.(),
        toRepoPath: (p) => relative(root, join(projectDir, isAbsolute(p) ? relative(real, realpathSync(p)) : p)),
      };
      return ctxTree;
    };

    const primary = treeContext(iso);
    const primaryState = iso.mode === 'worktree' ? treeState(iso.root) : undefined;
    let baselinesFrozen = false;

    const ensureBaseline = async (defenders, want, stage, { reuse = false, tree = primary } = {}) => {
      const key = defenders.join('\n');
      if (!baselineCache.has(key)) baselineCache.set(key, { runs: [], loadMessage: undefined, flakeFinished: false });
      const entry = baselineCache.get(key);
      if (entry.error) throw entry.error;
      const stopped = () => entry.runs.length > 0 && entry.runs[entry.runs.length - 1].outcome !== 'pass';
      const needed = (entry.runs.length < want && !stopped())
        || (want === confirmRuns && !entry.flakeFinished && entry.runs.length < confirmRuns && entry.runs[entry.runs.length - 1].outcome === 'fail');
      if (baselinesFrozen && needed) throw new Error('internal: a baseline was requested after the fan-out started');
      while (entry.runs.length < want && !stopped()) {
        stage(reuse ? 'reuse-baseline' : 'baseline', entry.runs.length + 1, want);
        const warm = tree.warmOk && !entry.noWarm && warmRunAllowed({ kind: 'baseline', ranHere: entry.runs.length, earlier: entry.runs.map((r) => r.outcome) });
        const res = await tree.runDefenders(defenders, [], warm ? { warm: {} } : undefined);
        if (res.warmFellBack) entry.noWarm = true;
        if (reuse) measurements.reuseBaselineRuns++;
        entry.runs.push(res.run);
        if (res.run.outcome !== 'pass') {
          entry.loadMessage = res.loadMessage;
          entry.loadHint = res.run.outcome === 'error' ? bareReporterHint(runnerCommand, projectDir) : undefined;
        }
      }
      if (want === confirmRuns && !entry.flakeFinished && entry.runs.length < confirmRuns && entry.runs[entry.runs.length - 1].outcome === 'fail') {
        for (let i = entry.runs.length; i < confirmRuns; i++) {
          stage('baseline-flake', i + 1, confirmRuns);
          entry.runs.push((await tree.runDefenders(defenders)).run);
        }
        entry.flakeFinished = true;
      }
      return entry;
    };

    const byRunner = (files) => {
      const groups = partitionConfigured(files);
      if (groups.size <= 1) return undefined;
      return Object.fromEntries([...groups].map(([r, group]) => [labelOf(r), group]));
    };

    const faults = scopedClaims.flatMap((claim) => claim.faults.map((fault, i) => ({ claim, fault, firstOfClaim: i === 0 })));
    const emitter = orderedEmitter(faults.length, (record) => { records.push(record); onProgress(record); });
    const settle = (index, record) => { ctx.settled.set(index, record); emitter.settle(index, record); };

    const failed = (common, err, tree, discoveryHashes) => {
      if (err?.cancelled || err instanceof PreconditionError) throw err;
      const record = errorRecord({ ...common, error: err, inputs: safeInputs(tree.iso.projectDir, common.fault, common.defenders, { testUniverseHash, discoveryHashes }) });
      onWarn(`${common.claim.id}/${common.fault.id}: ${record.detail.message} — reported as unverifiable so the rest of the run still produces evidence.`);
      return record;
    };

    const discoveries = new Map();
    const discoverTarget = (file) => {
      if (iso.mode !== 'worktree') return discoverDefendersDetailed(iso.projectDir, file, allTests);
      if (!discoveries.has(file)) discoveries.set(file, discoverDefendersDetailed(iso.projectDir, file, allTests, treeInventory()));
      return discoveries.get(file);
    };
    const faultDefendersAt = ({ claim, fault }, { dir, inv, native, discover, hashCache }) => phases.time('defender-resolution', async () => {
      const { requested } = defenderSelection(claim, fault);
      const declared = requested.length ? resolveDefenders(dir, requested, inv) : null;
      const excluded = declared && !commandTemplate ? declared.filter((file) => !ownerByFile.has(file)) : [];
      const shared = declared ? undefined : await native.resolve(discover(fault.file), fault.file, allTests);
      const mockInfo = declared ? classifyDefenders(dir, fault.file, declared) : { ...shared, canDetect: [...shared.canDetect], mocking: [...(shared.mocking ?? [])], signals: [...(shared.signals ?? [])], indeterminate: [...shared.indeterminate] };
      const defenders = declared ?? mockInfo.canDetect;
      const discoveryHashes = declared ? {} : hashDiscoveryDependencies(dir, mockInfo.dependencies, hashCache);
      return { declared, excluded, mockInfo, defenders, discoveryHashes };
    });
    const faultDefenders = (item) => faultDefendersAt(item, {
      dir: iso.projectDir,
      inv: treeInventory(),
      native: nativeDiscovery,
      discover: discoverTarget,
      hashCache: iso.mode === 'worktree' ? discoveryHashCache : new Map(),
    });

    const prePlanOne = async ({ claim, fault }) => {
      const { declared, excluded, mockInfo, defenders, discoveryHashes } = await faultDefenders({ claim, fault });
      if (declared && !commandTemplate) {
        for (const file of excluded) {
          const expectedOwner = owned.find((candidate) => candidate.owns?.(iso.projectDir, file));
          const check = expectedOwner && ownedChecked.get(expectedOwner);
          if (expectedOwner && check && !check.ok) {
            throw new PreconditionError(`${file} is a ${expectedOwner.name} test (${expectedOwner.name === 'python' ? 'it is a .py file' : `it lives under ${expectedOwner.name}'s testDir`}) but ${expectedOwner.name} is not resolvable for the ${mode === 'worktree' ? 'scratch worktree' : 'project'} (${check.message}).`, 'defender-misrouted');
          }
        }
        if (excluded.length) throw new PreconditionError(`${claim.id}/${fault.id}: defendedBy resolves to ${excluded.join(', ')}, but the configured runners do not collect ${excluded.length === 1 ? 'that file' : 'those files'}`, 'defender-excluded');
      }
      const stage = (name, i, n) => onStage({ claimId: claim.id, faultId: fault.id, stage: name, i, n });
      const common = { claim, fault, defenders, discovered: declared === null, byRunner: byRunner(defenders), mocking: mockInfo.mocking, signals: mockInfo.signals };
      try {
        if (!declared && mockInfo.indeterminate.length > 0) {
          return { record: discoveryIndeterminateRecord({ ...common, inputs: safeInputs(iso.projectDir, fault, defenders, { testUniverseHash, discoveryHashes }), indeterminate: mockInfo.indeterminate, unreadableConfigs: unreadableAliasConfigs(projectDir) }) };
        }
        const args = {
          ...common, typechecker, typecheckBudget: () => commandBudget?.runBudget(budgetMs) ?? budgetMs,
          typecheckCut: (granted, outcome) => commandBudget?.assertNotCut(granted, budgetMs, outcome.status === 'timeout' ? 1 : 0),
          allTests, iso, onWarn, confirmRuns, escalate, scopeEscalation: wholeSuiteEscalation !== true,
          commandRunner: Boolean(commandTemplate), bail: bailProbes, requireAssertionKill, onBailRerun, controlCache, stage,
          prior: prior.get(`${claim.id}/${fault.id}`)?.record, priorRunId: prior.get(`${claim.id}/${fault.id}`)?.runId,
          priorTypecheck: prior.get(`${claim.id}/${fault.id}`)?.typecheck, testUniverseHash, discoveryHashes,
          ensureBaseline, dependencyHasher, blastFor, historyRef: snapshot ?? (mode === 'worktree' ? head : 'HEAD'), historyDir: root,
        };
        return { args, pre: await prePlanFault(args), common, discoveryHashes };
      } catch (err) {
        return { record: failed(common, err, primary, discoveryHashes) };
      }
    };

    const finishPlanOne = async ({ args, pre, common, discoveryHashes }) => {
      try {
        const planned = await planFault(args, pre);
        if (planned.record) return planned;
        return { state: { ...planned.state, common } };
      } catch (err) {
        return { record: failed(common, err, primary, discoveryHashes) };
      }
    };

    const planOne = async (item) => {
      const pre = await prePlanOne(item);
      return pre.record ? pre : finishPlanOne(pre);
    };

    const measureBaselineSet = async ({ defenders, asks }, tree) => {
      for (const ask of asks) {
        let reused = false;
        if (ask.reuseAsk) {
          const live = await ensureBaseline(defenders, 1, ask.stage, { reuse: true, tree });
          reused = live.runs.every((run) => run.outcome === 'pass');
        }
        if (!reused && ask.fullAsk) await ensureBaseline(defenders, confirmRuns, ask.stage, { tree });
      }
    };

    const baselineAsks = (prePlanned) => {
      const sets = new Map();
      for (const p of prePlanned) {
        if (p.record || !(p.pre.reuseAsk || p.pre.fullAsk)) continue;
        const key = p.args.defenders.join('\n');
        if (!sets.has(key)) sets.set(key, { defenders: p.args.defenders, asks: [] });
        sets.get(key).asks.push({ reuseAsk: p.pre.reuseAsk, fullAsk: p.pre.fullAsk, stage: p.args.stage });
      }
      return [...sets.values()];
    };

    const freshTree = (worker = 0, options) => {
      const scratch = phases.time('extra-tree', () => createScratch({ repoRoot: root, projectDir, ref: snapshot ?? ref, scratchBase, nodeModules }));
      extraTrees.push(scratch);
      return { ...treeContext(scratch, worker, options), stateAtCreation: treeState(scratch.root) };
    };
    const releaseTrees = () => { while (extraTrees.length) { const scratch = extraTrees.pop(); try { endSessionOf(scratch); } catch {} try { scratch.cleanup(); } catch {} } };
    const releaseTreesExcept = (keepIso) => {
      for (let i = extraTrees.length - 1; i >= 0; i--) {
        const scratch = extraTrees[i];
        if (scratch === keepIso) continue;
        extraTrees.splice(i, 1);
        try { endSessionOf(scratch); } catch {}
        try { scratch.cleanup(); } catch {}
      }
    };
    const releaseTree = (tree) => {
      const idx = extraTrees.indexOf(tree.iso);
      if (idx !== -1) extraTrees.splice(idx, 1);
      try { endSessionOf(tree.iso); } catch {}
      tree.iso.cleanup();
    };

    await runScheduledProbes({
      faultWorkers, faults, scopedClaims, claims, commandBudget, budgetMs, confirmRuns,
      primary, iso, primaryState, freshTree, releaseTree, releaseTrees, releaseTreesExcept,
      endSessionOf, measurements, prePlanOne, finishPlanOne, planOne, baselineAsks,
      baselineCache, ensureBaseline, measureBaselineSet, commandTemplate, warmOn, runner,
      partitionConfigured, onWarn, settle, failed, freezeBaselines: () => { baselinesFrozen = true; },
      faultDefenders, testUniverseHash, dependencyHasher, typechecker, carry, onStage,
    });

    if (carry) {
      const carryTarget = selectCleanCarryTree({ iso, primary, primaryState, freshTree });
      try {
        const carryDepHasher = carryTarget.fresh ? createDependencyHasher(carryTarget.iso.projectDir, { cache: true }) : dependencyHasher;
        const carryNative = carryTarget.fresh ? createNativeDiscovery({ runner: commandTemplate ? null : runner, projectDir: carryTarget.iso.projectDir, timeoutMs: Math.min(DISCOVERY_TIMEOUT_MS, budgetMs), onNote: onWarn }) : null;
        const carryFaultDefenders = carryTarget.fresh
          ? (item) => faultDefendersAt(item, {
            dir: carryTarget.iso.projectDir,
            inv: undefined,
            native: carryNative,
            discover: (file) => discoverDefendersDetailed(carryTarget.iso.projectDir, file, allTests),
            hashCache: new Map(),
          })
          : faultDefenders;
        await runCarry({
          carry, claims, scopedClaims, iso: carryTarget.iso, faultDefenders: carryFaultDefenders, testUniverseHash, dependencyHasher: carryDepHasher,
          typechecker, typecheckerUnavailable: carryTarget.fresh, budgetMs, commandBudget, onStage,
          reusable: reusableRun(carry.document, policy),
          reuseReason: carryRefusal(carry.document, policy),
        });
      } finally {
        if (carryTarget.fresh) releaseTree(carryTarget.tree);
      }
    }
  } finally {
    for (const scratch of extraTrees.reverse()) {
      try { endSessionOf(scratch); } catch {}
      try { scratch.cleanup(); } catch {}
    }
    try { typechecker?.cleanup(); } catch {}
    try { endSessionOf(iso); } catch {}
    iso.cleanup();
  }

  if (installsBefore) {
    const changed = installsChangedSince(installsBefore, { repoRoot: root, projectDir, nodeModules });
    if (changed.length) {
      throw new PreconditionError(
        `the run changed the user's node_modules (${changed.length} entr${changed.length === 1 ? 'y' : 'ies'}: ${changed.slice(0, 5).join(', ')}${changed.length > 5 ? ', …' : ''}). ` +
        'Its verdicts are not reported. Reinstall (for example `pnpm install --frozen-lockfile` or `npm ci`) and report this as a TestGuard defect; if something else changed the install during the run, run the probe again.',
        'install-changed',
      );
    }
    boundary.installUnchanged = true;
  }

  commandBudget?.assertOpen();
  assertNotCancelled();
  const dirty = isDirty(root);
  measurements.runnerMs = runnerClock.totalMs;
  measurements.elapsedMs = performance.now() - measuredStart;
  measurements.overheadMs = measurements.elapsedMs - measurements.runnerMs;
  return {
    schemaVersion: 1,
    tool: { name: 'testguard', version: toolVersion },
    run: {
      id: runId(startedAt),
      startedAt,
      finishedAt: new Date().toISOString(),
      repo: { head, dirty, ...(snapshot ? { snapshot } : {}), ...(ignoredDirty.length ? { ignoredDirty } : {}) },
      runner: recordedRunner,
      instrument,
      ...(typechecker ? { typecheck: typechecker.spec } : {}),
      reuse: reuseSummary(records),
      ...(runnersUsed.size > 1 ? { runners: [...runnersUsed].map(([n, v]) => ({ name: n, ...(v ? { version: v } : {}) })) } : {}),
      confirmRuns,
      measurements,
      ...(!runnerCommand ? { workers: serial ? 1 : workers } : {}),
      ...(serial && !runnerCommand ? { serial: true } : {}),
      ...(faultWorkers > 1 ? { faultWorkers } : {}),
      ...fanOutPolicy({ faultWorkersSource, cpus }),
      ...(contention.detected ? { contention: recordedContention(contention) } : {}),
      ...(confirmRuns < 3 ? { provisional: true } : {}),
      ...(bailProbes ? { bail: true } : {}),
      ...(warmOn ? { warmRunner: true } : {}),
      ...(wholeSuiteEscalation === true ? { escalationScope: 'whole-suite' } : {}),
      mode: iso.mode,
      writeBoundary: boundary,
    },
    records,
    origins: recordedOriginSummary(records),
  };
}
