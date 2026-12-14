import { performance } from 'node:perf_hooks';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { BudgetExhaustedError } from '../command-budget.mjs';
import { assertNotCancelled } from './runners/lifecycle.mjs';
import { PreconditionError } from './worktree.mjs';
import { locate } from './inject.mjs';
import { sha256 } from '../util/hash.mjs';
import { defenderSelection, subjectOf, inputsMatch } from './attribution.mjs';
import { needsFaultRecheck } from './typecheck.mjs';
import { warmRunAllowed } from './warm-policy.mjs';
import { fillSlots, resetCleanTree } from './tree-reuse.mjs';
import { createOverlapTracker, needsSerialRemeasure, runPool } from './fan-out.mjs';
import { measureFault } from './measure-fault.mjs';
import { faultInputs, typecheckFault } from './preflight.mjs';

const BATCHABLE_ISOLATED_RUNNERS = new Set(['vitest', 'jest']);

/** Only runners with per-file test isolation (vitest, jest) may share a batched baseline union run. */
export const isBatchableBaselineRunner = (name) => BATCHABLE_ISOLATED_RUNNERS.has(name);

/**
 * Extract a single defender set's baseline run from a batched union report so
 * `baselineRuns` records the counts and duration for the exact files that set
 * uses. Returns null when the union failed or any defender file is missing.
 */
export function sliceBatchedRun(res, defenders, treeDir) {
  if (res?.run?.outcome !== 'pass' || !Array.isArray(res.byFile) || !defenders?.length) return null;
  let treeReal = treeDir;
  try { treeReal = realpathSync(treeDir); } catch {}
  const toRel = (filePath) => {
    const raw = String(filePath);
    if (!isAbsolute(raw)) return raw.split('\\').join('/');
    try {
      const realFile = realpathSync(raw);
      return relative(treeReal, realFile).split(sep).join('/');
    } catch {
      return relative(treeDir, resolve(treeDir, raw)).split(sep).join('/');
    }
  };
  const byRel = new Map();
  for (const entry of res.byFile) {
    byRel.set(toRel(entry.file), entry);
  }
  let total = 0;
  let passed = 0;
  let failed = 0;
  let durationMs = 0;
  for (const def of defenders) {
    const entry = byRel.get(def.split('\\').join('/'));
    if (!entry || entry.outcome !== 'pass' || (entry.tests?.total ?? 0) === 0) return null;
    total += entry.tests.total;
    passed += entry.tests.passed;
    failed += entry.tests.failed;
    durationMs += entry.durationMs ?? 0;
  }
  return {
    outcome: 'pass',
    tests: { total, passed, failed },
    assertionFailures: 0,
    exceptionFailures: 0,
    durationMs: durationMs || res.run.durationMs,
    ...(res.run.process !== undefined ? { process: res.run.process } : {}),
  };
}

export async function runScheduledProbes({
  faultWorkers, faults, scopedClaims, claims, commandBudget, budgetMs, confirmRuns,
  primary, iso, primaryState, freshTree, releaseTree, releaseTrees, releaseTreesExcept,
  endSessionOf, measurements, unsafeMark, prePlanOne, finishPlanOne, planOne, baselineAsks,
  baselineCache, ensureBaseline, measureBaselineSet, commandTemplate, warmOn, runner,
  partitionConfigured, onWarn, settle, failed, freezeBaselines, faultDefenders,
  testUniverseHash, dependencyHasher, typechecker, carry, onStage,
}) {
  const isPrimaryClean = () => {
    if (iso.mode !== 'worktree' || primaryState === undefined) return true;
    try { return resetCleanTree(primary, primaryState); } catch { return false; }
  };

  const measureOne = async (state, tree, opts) => {
    try {
      return await measureFault(state, tree, opts);
    } catch (err) {
      return failed(state.common, err, tree, state.discoveryHashes);
    }
  };

  const fatalToTheRun = (err) => Boolean(err?.cancelled) || err instanceof PreconditionError;

  if (faultWorkers === 1) {
    for (const [index, item] of faults.entries()) {
      if (item.firstOfClaim) commandBudget?.assertOpen();
      commandBudget?.assertOpen();
      const planned = await planOne(item);
      settle(index, planned.record ?? await measureOne(planned.state, primary));
    }
  } else {
    const unsafe = new Set();
    const setKey = (state) => state.defenders.join('\n');
    const markUnsafe = (key, why) => {
      if (unsafe.has(key)) return;
      unsafe.add(key);
      onWarn(`defender set ${key.split('\n').join(', ')} is not parallel-safe: ${why}, so its tests share something across scratch trees (a fixed port, a database, a temp path). Its faults are measured with nothing else in flight. Make those tests hermetic (an ephemeral port, a per-run directory) to get the fan-out back for them.`);
    };
    const tagUnsafe = (state, record) => {
      if (record.reusedFrom || !record.detail) return record;
      if (unsafe.has(setKey(state))) record.detail.notParallelSafe = true;
      if (state.claim.serial === true) record.detail.serialDeclared = true;
      return record;
    };
    Object.assign(measurements, { aloneConfirmRuns: 0, aloneConfirmMs: 0, remeasuredFaults: 0, remeasureMs: 0 });

    const prePlanned = [];
    for (const [index, item] of faults.entries()) {
      if (item.firstOfClaim) commandBudget?.assertOpen();
      commandBudget?.assertOpen();
      let p = await prePlanOne(item);
      if (!p.record && !p.pre.reuseAsk && !p.pre.fullAsk) {
        const planned = await finishPlanOne(p);
        p = { record: planned.record ?? await measureOne(planned.state, primary) };
      }
      prePlanned.push(p);
      if (p.record) settle(index, p.record);
    }

    const sets = baselineAsks(prePlanned);
    const batchable = [];
    if (!commandTemplate && sets.length >= 2 && confirmRuns > 1 && isBatchableBaselineRunner(runner.name)) {
      for (const set of sets) {
        const singleBuiltIn = set.asks.every((a) => !a.reuseAsk && a.fullAsk)
          && (() => { const g = partitionConfigured(set.defenders); return g.size === 1 && g.has(runner); })();
        if (singleBuiltIn) batchable.push(set);
      }
    }
    const batchSet = batchable.length >= 2 ? new Set(batchable) : new Set();

    const baselineSlots = [primary];
    for (let i = 1; i < Math.min(faultWorkers, sets.length); i++) {
      commandBudget?.assertOpen();
      baselineSlots.push(freshTree(i));
    }
    const baselineContended = baselineSlots.length > 1;
    const runSetOn = (set, tree) => (batchSet.has(set)
      ? ensureBaseline(set.defenders, 1, set.asks[0].stage, { tree })
      : measureBaselineSet(set, tree));
    if (sets.length) {
      await runPool(sets, baselineSlots, async (set, tree) => {
        try {
          await runSetOn(set, tree);
        } catch (err) {
          if (fatalToTheRun(err)) throw err;
          const key = set.defenders.join('\n');
          if (!baselineCache.has(key)) baselineCache.set(key, { runs: [], loadMessage: undefined, flakeFinished: false });
          baselineCache.get(key).error = err;
        }
      }, { beforeEach: () => commandBudget?.assertOpen() });
    }
    const keptTrees = baselineSlots.slice(1);
    if (baselineContended) {
      for (const set of sets) {
        const key = set.defenders.join('\n');
        const entry = baselineCache.get(key);
        if (!entry || entry.error || entry.runs.length === 0 || entry.runs.every((run) => run.outcome === 'pass')) continue;
        commandBudget?.assertOpen();
        baselineCache.delete(key);
        const fresh = freshTree(0, { warm: false });
        try {
          await measureBaselineSet(set, fresh);
        } catch (err) {
          if (fatalToTheRun(err)) throw err;
          if (!baselineCache.has(key)) baselineCache.set(key, { runs: [], loadMessage: undefined, flakeFinished: false });
          baselineCache.get(key).error = err;
        } finally {
          releaseTree(fresh);
        }
        const updated = baselineCache.get(key);
        updated.remeasuredSerially = true;
        if (!updated.error && updated.runs.length > 0 && updated.runs.every((run) => run.outcome === 'pass')) markUnsafe(key, 'its baseline failed beside other defender sets and passed alone');
      }
    }

    if (batchSet.size >= 2) {
      const eligible = batchable.filter((set) => {
        const key = set.defenders.join('\n');
        const entry = baselineCache.get(key);
        return entry && !entry.error && !unsafe.has(key) && entry.runs.length > 0 && entry.runs.length < confirmRuns && entry.runs.every((run) => run.outcome === 'pass');
      });
      if (eligible.length >= 2) {
        const remaining = confirmRuns - 1;
        const unionDefenders = [...new Set(eligible.flatMap((s) => s.defenders))];
        const unionRuns = [];
        const slicedPerSet = new Map(eligible.map((s) => [s.defenders.join('\n'), []]));
        let unionOk = true;
        try {
          for (let b = 0; b < remaining; b++) {
            commandBudget?.assertOpen();
            eligible[0].asks[0].stage('baseline', b + 2, confirmRuns);
            const warm = primary.warmOk && warmRunAllowed({ kind: 'baseline', ranHere: unionRuns.length, earlier: unionRuns.map((r) => r.outcome) });
            const res = await primary.runDefenders(unionDefenders, [], warm ? { warm: {} } : undefined);
            unionRuns.push(res.run);
            if (res.run.outcome !== 'pass') { unionOk = false; break; }
            for (const set of eligible) {
              const sliced = sliceBatchedRun(res, set.defenders, primary.iso.projectDir);
              if (!sliced) { unionOk = false; break; }
              slicedPerSet.get(set.defenders.join('\n')).push(sliced);
            }
            if (!unionOk) break;
          }
        } catch (err) {
          if (fatalToTheRun(err)) throw err;
          unionOk = false;
        }
        if (unionOk) {
          for (const set of eligible) baselineCache.get(set.defenders.join('\n')).runs.push(...slicedPerSet.get(set.defenders.join('\n')));
        } else {
          for (const set of eligible) {
            commandBudget?.assertOpen();
            try {
              await measureBaselineSet(set, primary);
            } catch (err) {
              if (fatalToTheRun(err)) throw err;
              baselineCache.get(set.defenders.join('\n')).error = err;
            }
          }
        }
      } else if (eligible.length === 1) {
        try {
          await measureBaselineSet(eligible[0], primary);
        } catch (err) {
          if (fatalToTheRun(err)) throw err;
          baselineCache.get(eligible[0].defenders.join('\n')).error = err;
        }
      }
    }
    freezeBaselines();

    const pending = [];
    const serialLane = [];
    for (const [index, p] of prePlanned.entries()) {
      if (p.record) continue;
      const planned = await finishPlanOne(p);
      if (planned.record) settle(index, planned.record);
      else if (!planned.state.mutate) settle(index, await measureOne(planned.state, primary));
      else if (unsafe.has(setKey(planned.state)) || planned.state.claim.serial === true) serialLane.push({ index, state: planned.state });
      else pending.push({ index, state: planned.state });
    }

    const firstSlot = isPrimaryClean() ? primary : freshTree(0);
    const { slots: faultSlots } = fillSlots({
      kept: keptTrees,
      count: Math.min(faultWorkers, pending.length),
      fresh: (i) => { commandBudget?.assertOpen(); return freshTree(i); },
      release: releaseTree,
    });
    const slots = [firstSlot, ...faultSlots];
    const overlap = createOverlapTracker();
    const outcomes = [];
    await runPool(pending, slots, async ({ index, state }, tree) => {
      const token = overlap.enter();
      let result;
      try {
        result = await measureOne(state, tree, { overlap });
      } finally {
        overlap.leave(token);
      }
      outcomes.push({ index, state, result, contended: token.contended });
    }, { beforeEach: () => commandBudget?.assertOpen() });

    const preCandidate = faultSlots.find((s) => s.iso !== iso);
    releaseTreesExcept(preCandidate?.iso);
    let reusableTree = preCandidate && resetCleanTree(preCandidate) ? preCandidate : null;
    if (preCandidate && !reusableTree) releaseTree(preCandidate);

    outcomes.sort((a, b) => a.index - b.index);
    const finals = [];
    const remeasure = [];
    const confirm = [];
    for (const o of outcomes) {
      if (o.result.deferred) confirm.push(o);
      else if (o.result.disagreed) { markUnsafe(setKey(o.state), 'its runs beside other faults failed where a run alone passed'); remeasure.push(o); }
      else if (o.contended && needsSerialRemeasure(o.result)) remeasure.push(o);
      else finals.push({ index: o.index, state: o.state, record: o.result });
    }

    if (confirm.length) {
      const solo = reusableTree ?? freshTree(0, { warm: false });
      try { endSessionOf(solo.iso); } catch {}
      solo.warmOk = false;
      reusableTree = solo;
      try {
        for (const o of confirm) {
          if (unsafe.has(setKey(o.state))) { remeasure.push(o); continue; }
          commandBudget?.assertOpen();
          const started = performance.now();
          const result = await measureOne(o.state, solo, { priorRuns: o.result.runs, allAlone: true });
          measurements.aloneConfirmRuns++;
          measurements.aloneConfirmMs += performance.now() - started;
          if (result.disagreed) { markUnsafe(setKey(o.state), 'its runs beside other faults failed where a run alone passed'); remeasure.push(o); }
          else if (result.verdict === 'killed') finals.push({ index: o.index, state: o.state, record: result });
          else remeasure.push(o);
        }
      } finally {
        if (!resetCleanTree(solo)) {
          releaseTree(solo);
          reusableTree = null;
        }
      }
    }

    for (const f of finals.splice(0)) {
      const runs = f.record.detail?.probeRuns ?? [];
      if (f.record.verdict === 'killed' && unsafe.has(setKey(f.state)) && !runs.every((run) => run.alone)) remeasure.push(f);
      else finals.push(f);
    }
    for (const f of finals) settle(f.index, tagUnsafe(f.state, f.record));

    const alone = [...remeasure.map((o) => ({ ...o, again: true })), ...serialLane].sort((a, b) => a.index - b.index);
    if (reusableTree) {
      try { endSessionOf(reusableTree.iso); } catch {}
      reusableTree.warmOk = false;
    }
    try {
      for (const o of alone) {
        commandBudget?.assertOpen();
        const started = performance.now();
        let tree;
        if (o.again) {
          tree = freshTree(0, { warm: false });
        } else {
          if (reusableTree && !resetCleanTree(reusableTree)) {
            releaseTree(reusableTree);
            reusableTree = null;
          }
          tree = reusableTree ?? (reusableTree = freshTree(0, { warm: false }));
        }
        let record;
        try {
          record = await measureOne(o.state, tree, { allAlone: true });
        } finally {
          if (o.again) {
            releaseTree(tree);
          } else if (!resetCleanTree(tree)) {
            releaseTree(tree);
            if (reusableTree === tree) reusableTree = null;
          }
        }
        if (o.again) {
          record.detail.remeasuredSerially = true;
          measurements.remeasuredFaults++;
          measurements.remeasureMs += performance.now() - started;
        }
        settle(o.index, tagUnsafe(o.state, record));
      }
    } finally {
      releaseTrees();
    }
  }
}

export async function runCarry({
  carry, claims, scopedClaims, iso, faultDefenders, testUniverseHash, dependencyHasher,
  typechecker, typecheckerUnavailable = false, budgetMs, commandBudget, onStage, reusable, reuseReason,
}) {
  if (!carry) return;
  if (!reusable) {
    carry.done({ compatible: false, reason: reuseReason });
    return;
  }
  const selected = new Set(scopedClaims.map((c) => c.id));
  const byKey = new Map(carry.document.records.map((r) => [`${r.claim.id}/${r.subject.id}`, r]));
  const decisions = new Map();
  for (const claim of claims.claims) {
    if (selected.has(claim.id)) continue;
    for (const fault of claim.faults) {
      const key = `${claim.id}/${fault.id}`;
      if (!byKey.has(key)) continue;
      commandBudget?.assertOpen();
      const decision = await carryOne(claim, fault, byKey.get(key));
      decisions.set(key, decision);
    }
  }
  carry.done({ compatible: true, decisions });

  async function carryOne(claim, fault, priorRecord) {
    try {
      const { declared, excluded, mockInfo, defenders, discoveryHashes } = await faultDefenders({ claim, fault });
      if (excluded.length || (!declared && mockInfo.indeterminate.length > 0)) return 'inputs-changed';
      const inputs = faultInputs({ treeDir: iso.projectDir, fault, defenders, testUniverseHash, discoveryHashes, dependencyHasher });
      const contentHash = subjectOf(fault, sha256).contentHash;
      if (!inputsMatch(priorRecord, { claim, inputs, ...defenderSelection(claim, fault), resolved: defenders, contentHash })) return 'inputs-changed';
      if (typechecker && defenders.length > 0 && needsFaultRecheck(carry.document.run.typecheck, typechecker.spec)) {
        if (typecheckerUnavailable) return 'inputs-changed';
        const targetPath = join(iso.projectDir, fault.file);
        const anchor = existsSync(targetPath) ? locate(readFileSync(targetPath, 'utf8'), fault) : { status: 'file-missing' };
        if (anchor.status === 'ok') {
          const stage = (name, i, n) => onStage({ claimId: claim.id, faultId: fault.id, stage: name, i, n });
          const checked = await typecheckFault({ typechecker, iso, fault, budgetMs: commandBudget?.runBudget(budgetMs) ?? budgetMs, stage, detail: {}, cut: (granted, outcome) => commandBudget?.assertNotCut(granted, budgetMs, outcome.status === 'timeout' ? 1 : 0) });
          if (checked.status !== priorRecord.detail?.typecheck) return 'inputs-changed';
        }
      }
      return 'inputs-match';
    } catch (error) {
      if (error instanceof BudgetExhaustedError) throw error;
      assertNotCancelled();
      return 'inputs-changed';
    }
  }
}
