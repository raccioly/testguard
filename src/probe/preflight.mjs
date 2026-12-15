import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { gitRaw, isDirty, snapshotWorkingTree } from '../git.mjs';
import { createInventory } from '../util/glob.mjs';
import { hashFile, sha256 } from '../util/hash.mjs';
import { BudgetExhaustedError } from '../command-budget.mjs';
import { PreconditionError } from './worktree.mjs';
import { applyFault, locate } from './inject.mjs';
import { resolveDefenders } from './runners/shared.mjs';
import { selectRunner, discoverRunnerManifest, OWNED_RUNNERS } from './runners/index.mjs';
import { discoverDefendersDetailed, unsupportedDiscovery } from './discover.mjs';
import { defenderSelection, flakeRate, isReusable, subjectOf } from './attribution.mjs';
import { isBailedWeakKill } from './kill-kind.mjs';
import { mayKeepWorkingListings, parseStatusRecords } from './discovery-reuse.mjs';
import { needsFaultRecheck } from './typecheck.mjs';
import { watchConfigFile, ignoredDirtyFiles } from './reuse-policy.mjs';

const refusedByTypecheck = (typecheck) => typecheck?.status === 'diagnostics' || typecheck?.status === 'timeout';

export function hashDiscoveryDependencies(projectDir, dependencies = [], cache = new Map()) {
  return Object.fromEntries(dependencies.map((file) => {
    if (!cache.has(file)) cache.set(file, hashFile(join(projectDir, file)));
    return [file, cache.get(file)];
  }));
}

export async function typecheckFault({ typechecker, iso, fault, budgetMs, stage, detail, cut }) {
  if (!typechecker.applicable(fault.file)) return { status: 'not-applicable' };
  const mutation = applyFault(iso.projectDir, fault, { inPlace: iso.mode === 'in-place' });
  if (!mutation.applied) throw new Error(`internal: applyFault failed for ${fault.file} (${mutation.anchor?.status ?? 'unknown'})`);
  try {
    stage('typecheck', 1, 1);
    const outcome = await typechecker.check({ budgetMs, files: [fault.file] });
    cut?.(budgetMs, outcome);
    return outcome;
  } finally {
    mutation.restore();
    if (mutation.restoreSkipped) detail.restoreSkipped = mutation.restoreSkipped;
  }
}

export function faultInputs({ treeDir, fault, defenders, testUniverseHash, discoveryHashes = {}, dependencyHasher }) {
  const targetPath = join(treeDir, fault.file);
  return {
    targetHash: existsSync(targetPath) ? hashFile(targetPath) : sha256(''),
    defenderHashes: Object.fromEntries(defenders.map((f) => [f, hashFile(join(treeDir, f))])),
    testUniverseHash,
    discoveryHashes,
    ...dependencyHasher.inputsFor([fault.file, ...defenders]),
  };
}

/** Check working-tree cleanliness in worktree mode; returns snapshot/ignoredDirty/workingListings. */
export async function checkDirtyWorktree({
  mode, includeDirty, refExplicit, ignoreDirty, ref, head, root, projectDir, scopedClaims,
  targets, runnerCommand, runnerName, python, budgetMs, commandBudget, configFile, phases, onWarn, ctx,
}) {
  let snapshot;
  let ignoredDirty = [];
  let workingListings;
  let dirtyRecords;
  if (mode !== 'worktree') return { snapshot, ignoredDirty, workingListings, dirtyRecords };

  if (includeDirty) {
    if (isDirty(root)) { snapshot = snapshotWorkingTree(root); ctx.snapshot = snapshot; }
    return { snapshot, ignoredDirty, workingListings, dirtyRecords };
  }

  const watched = new Set(targets);
  const statusRecords = phases.time('dirty-status', () => parseStatusRecords(gitRaw(['status', '--porcelain=v1', '-z'], root)));
  const dirtyPaths = statusRecords.map((record) => record.path);
  if (!dirtyPaths.length) return { snapshot, ignoredDirty, workingListings, dirtyRecords };

  const watchConfigNames = () => {
    for (const config of [
      'package.json', 'pnpm-workspace.yaml', 'pnpm-workspace.yml', 'lerna.json', 'nx.json', 'turbo.json', 'rush.json', 'workspace.json',
      ...['js', 'mjs', 'cjs', 'ts', 'mts', 'cts'].flatMap((ext) => [`vitest.config.${ext}`, `vite.config.${ext}`, `vitest.workspace.${ext}`, `jest.config.${ext}`, `playwright.config.${ext}`]),
      'vitest.workspace.json',
    ]) watched.add(relative(root, join(projectDir, config)));
  };
  const refusal = (dirty) => new PreconditionError(`${dirty.length} defender/target file${dirty.length === 1 ? ' has' : 's have'} uncommitted changes (${dirty.join(', ')}); worktree mode probes HEAD (${head.slice(0, 7)}), so those changes would be silently ignored. Commit them, run with --include-dirty to probe the working tree, use --in-place, or --ignore-dirty if you mean HEAD as committed.`, 'dirty-tree');

  let index;
  const inventory = () => (index ??= createInventory(projectDir));

  if (!refExplicit && !ignoreDirty) {
    phases.time('defender-resolution', () => {
      for (const claim of scopedClaims) {
        for (const fault of claim.faults) {
          const { requested } = defenderSelection(claim, fault);
          if (!requested.length) continue;
          for (const d of resolveDefenders(projectDir, requested, inventory())) watched.add(relative(root, join(projectDir, d)));
          for (const g of requested) if (!g.includes('*')) watched.add(relative(root, join(projectDir, g)));
        }
      }
    });
    watchConfigNames();
    watchConfigFile(watched, { root, projectDir, configFile });
    const early = dirtyPaths.filter((path) => watched.has(path));
    if (early.length) throw refusal(early);
  }

  let configuredFiles;
  if (!runnerCommand) {
    await phases.time('runner-discovery', async () => {
      const budgetFor = () => commandBudget?.runBudget(budgetMs) ?? budgetMs;
      const selected = await selectRunner({ projectDir, sourceDir: projectDir, python, name: runnerName, budgetMs: budgetFor(), budgetFor });
      commandBudget?.assertOpen();
      if (selected.error) throw new PreconditionError(`cannot verify dirty defender/config inputs because test discovery failed (${selected.error})`, 'discovery-failed');
      const manifests = new Map([[selected.runner, selected.manifest]]);
      const listings = new Map([[selected.runner, { manifest: selected.manifest, engine: selected.engine }]]);
      const primaryIsPython = ['python', 'pytest', 'unittest'].includes(selected.runner.name);
      const owned = OWNED_RUNNERS.filter((candidate) => candidate !== selected.runner && !(candidate.name === 'python' && primaryIsPython));
      for (const candidate of owned) {
        const check = await candidate.check({ projectDir, sourceDir: projectDir, python, budgetMs: budgetFor(), budgetFor });
        commandBudget?.assertOpen();
        if (!check.ok) continue;
        try {
          const manifest = await discoverRunnerManifest(candidate, check, projectDir, budgetFor());
          manifests.set(candidate, manifest);
          listings.set(candidate, { manifest, engine: check.engine });
        } catch (error) {
          if (error instanceof BudgetExhaustedError) throw error;
          throw new PreconditionError(`cannot verify dirty defender/config inputs because ${candidate.name} discovery failed (${error.message})`, 'discovery-failed');
        }
      }
      if (mayKeepWorkingListings({ refExplicit, ignoreDirty })) { workingListings = listings; dirtyRecords = statusRecords; }
      configuredFiles = Object.freeze([...new Set([...manifests.values()].flatMap((manifest) => manifest.files))].sort());
      for (const manifest of manifests.values()) {
        for (const file of manifest.files) watched.add(relative(root, join(projectDir, file)));
        for (const config of manifest.configFiles) {
          if (!config.path.startsWith('@module/')) watched.add(relative(root, join(projectDir, config.path)));
        }
      }
    });
  }

  phases.time('defender-resolution', () => {
    const discoveries = new Map();
    const discover = (file) => {
      if (!discoveries.has(file)) discoveries.set(file, discoverDefendersDetailed(projectDir, file, configuredFiles, configuredFiles === undefined ? inventory() : undefined));
      return discoveries.get(file);
    };
    for (const claim of scopedClaims) {
      for (const fault of claim.faults) {
        const { requested } = defenderSelection(claim, fault);
        const discovered = requested.length ? null : discover(fault.file);
        const declared = requested.length ? resolveDefenders(projectDir, requested, inventory()) : discovered.canDetect;
        for (const d of declared) watched.add(relative(root, join(projectDir, d)));
        for (const dependency of discovered?.dependencies ?? []) watched.add(relative(root, join(projectDir, dependency)));
        for (const g of requested) if (!g.includes('*')) watched.add(relative(root, join(projectDir, g)));
      }
    }
  });
  watchConfigNames();
  const configPath = watchConfigFile(watched, { root, projectDir, configFile });
  const dirty = dirtyPaths.filter((path) => watched.has(path));
  if (dirty.length && !refExplicit && !ignoreDirty) throw refusal(dirty);

  const { configApplied, ignored } = ignoredDirtyFiles(dirty, configPath);
  if (configApplied) onWarn(`${configFile} has uncommitted changes; its working-tree version sets how the tests run (it is read like the flags typed with this command), while ${ref === 'HEAD' ? 'HEAD' : ref} (${head.slice(0, 7)}) is probed as committed. Commit it, or pass --no-config, if that is not what you mean.`);
  if (ignored.length) {
    ignoredDirty = ignored.sort();
    ctx.ignoredDirty = ignoredDirty;
    onWarn(`${ignored.length} defender/target file${ignored.length === 1 ? ' has' : 's have'} uncommitted changes (${ignored.join(', ')}); probing ${ref === 'HEAD' ? `HEAD (${head.slice(0, 7)})` : `${ref} (${head.slice(0, 7)})`} as committed — the working-tree versions are NOT what is being probed. Recorded in the evidence as repo.ignoredDirty.`);
  }
  return { snapshot, ignoredDirty, workingListings, dirtyRecords };
}

export async function prePlanFault(args) {
  const { typechecker, typecheckBudget, typecheckCut, claim, fault, defenders, iso, dependencyHasher, stage, prior, priorTypecheck, testUniverseHash, discoveryHashes = {} } = args;
  const targetPath = join(iso.projectDir, fault.file);
  const targetExists = existsSync(targetPath);
  const inputs = faultInputs({ treeDir: iso.projectDir, fault, defenders, testUniverseHash, discoveryHashes, dependencyHasher });

  const subject = subjectOf(fault, sha256);
  const anchor = defenders.length > 0
    ? (targetExists ? locate(readFileSync(targetPath, 'utf8'), fault) : { status: 'file-missing', hits: 0, expected: fault.expectHits ?? 1 })
    : null;

  let typecheck;
  const detail = { baselineRuns: [], probeRuns: [] };
  const reusable = isReusable(prior, { claim, inputs, ...defenderSelection(claim, fault), resolved: defenders, contentHash: subject.contentHash }) && !isBailedWeakKill(prior);
  const digestVouches = Boolean(typechecker) && reusable && prior?.detail?.typecheck !== undefined && !needsFaultRecheck(priorTypecheck, typechecker.spec);
  if (typechecker && anchor?.status === 'ok' && !digestVouches) {
    typecheck = await typecheckFault({ typechecker, iso, fault, budgetMs: typecheckBudget(), stage, detail, cut: typecheckCut });
  }
  const known = typecheck ?? (digestVouches && anchor?.status === 'ok' ? { status: prior.detail.typecheck } : undefined);
  const typecheckAgrees = !typechecker || known === undefined || known.status === prior?.detail?.typecheck;
  const reusedOutright = reusable && typecheckAgrees && (defenders.length === 0 || known?.status === 'diagnostics');
  const reuseAsk = reusable && typecheckAgrees && !reusedOutright;
  const fullAsk = !reusedOutright && anchor?.status === 'ok' && !refusedByTypecheck(known);
  return { targetExists, inputs, subject, anchor, typecheck, typecheckAgrees, reusable, detail, reusedOutright, reuseAsk, fullAsk };
}

export async function planFault(args, pre) {
  const { typechecker, claim, fault, defenders, confirmRuns, ensureBaseline, stage, prior, priorRunId } = args;
  const { targetExists, inputs, subject, detail } = pre;
  let { typecheck } = pre;

  if (pre.reusedOutright) {
    const { carried, ...reused } = prior;
    return { record: { ...reused, defenders: { ...prior.defenders, ...defenderSelection(claim, fault) }, reusedFrom: prior.reusedFrom ?? priorRunId } };
  }
  if (pre.reuseAsk) {
    const live = defenders.length ? await ensureBaseline(defenders, 1, stage, { reuse: true }) : null;
    if (!live || live.runs.every((run) => run.outcome === 'pass')) {
      const { carried, ...reused } = prior;
      const unsupported = prior.verdict === 'nocover' && prior.defenders?.discovered && !prior.detail?.reason ? unsupportedDiscovery(fault.file) : null;
      if (unsupported) reused.detail = { ...prior.detail, ...unsupported };
      return { record: { ...reused, defenders: { ...prior.defenders, ...defenderSelection(claim, fault) }, reusedFrom: prior.reusedFrom ?? priorRunId } };
    }
  }

  let anchor = pre.anchor;
  if (typechecker && typecheck === undefined && anchor?.status === 'ok' && defenders.length > 0) {
    typecheck = await typecheckFault({ typechecker, iso: args.iso, fault, budgetMs: args.typecheckBudget(), stage, detail, cut: args.typecheckCut });
  }

  if (defenders.length > 0) {
    if (anchor.status === 'ok' && typechecker) {
      detail.typecheck = typecheck.status;
      if (typecheck.message) detail.message = typecheck.message;
    }
    if (pre.fullAsk) {
      const baseline = await ensureBaseline(defenders, confirmRuns, stage);
      detail.baselineRuns = [...baseline.runs];
      if (baseline.remeasuredSerially) detail.baselineRemeasuredSerially = true;
      const rate = flakeRate(baseline.runs);
      if (rate) detail.flakeRate = rate;
      if (baseline.runs.some((r) => r.outcome === 'error')) {
        anchor = { status: 'defenders-failed-to-load', hits: anchor.hits, expected: anchor.expected, message: baseline.loadHint ? `${baseline.loadMessage ?? 'the defenders did not load'}\n${baseline.loadHint}` : baseline.loadMessage };
        if (baseline.loadMessage) detail.message = String(baseline.loadMessage).split('\n')[0].slice(0, 1024);
        if (baseline.loadHint) detail.message = `${detail.message ? `${detail.message} ` : ''}${baseline.loadHint}`.slice(0, 1024);
      }
    }
  }
  const mutate = anchor?.status === 'ok' && !refusedByTypecheck(typecheck) && detail.baselineRuns.every((r) => r.outcome === 'pass') && detail.baselineRuns.length === confirmRuns;
  return { state: { ...args, targetExists, inputs, subject, detail, anchor, mutate, typecheck } };
}
