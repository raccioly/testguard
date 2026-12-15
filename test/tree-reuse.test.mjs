// #293 part 4: the baseline phase's scratch trees serve the fault phase, but
// only while git sees each exactly as it was created.
import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fillSlots, resetCleanTree, selectCleanCarryTree, treeState } from '../src/probe/tree-reuse.mjs';
import { runScheduledProbes } from '../src/probe/scheduler.mjs';
import { FIXTURE_GIT } from './helpers/git.mjs';

const tree = (worker, state) => ({ worker, stateAtCreation: 'clean', iso: { root: `/t${worker}` }, now: state });
const run = (kept, count) => {
  const released = [];
  const created = [];
  const r = fillSlots({ kept, count, release: (t) => released.push(t.worker), fresh: (i) => { created.push(i); return { worker: i, fresh: true }; }, stateOf: (t) => t.now });
  return { ...r, released, created };
};

describe('fillSlots', () => {
  it('reuses every unchanged kept tree for the worker index it had', () => {
    const r = run([tree(1, 'clean'), tree(2, 'clean'), tree(3, 'clean')], 4);
    expect(r.slots.map((s) => [s.worker, Boolean(s.fresh)])).toEqual([[1, false], [2, false], [3, false]]);
    expect(r).toMatchObject({ reused: 3, released: [], created: [] });
  });

  it('replaces a tree git no longer sees as created, and one that cannot be read', () => {
    const unreadable = { ...tree(2, 'x'), iso: { root: '/gone' } };
    const r = fillSlots({ kept: [tree(1, ' M src/a.mjs\0'), unreadable], count: 3, release: () => {}, fresh: (i) => ({ worker: i, fresh: true }), stateOf: (t) => { if (t === unreadable) throw new Error('no tree'); return t.now; } });
    expect(r.slots.map((s) => Boolean(s.fresh))).toEqual([true, true]);
    expect(r.reused).toBe(0);
    const released = run([tree(1, '?? left-over.txt\0')], 2);
    expect(released).toMatchObject({ released: [1], created: [1], reused: 0 });
  });

  it('creates what is missing and releases what the fault phase does not need', () => {
    expect(run([tree(1, 'clean')], 3)).toMatchObject({ reused: 1, created: [2], released: [] });
    expect(run([tree(1, 'clean'), tree(2, 'clean'), tree(3, 'clean')], 2)).toMatchObject({ reused: 1, created: [], released: [2, 3] });
  });
});

describe('treeState and resetCleanTree', () => {
  const setupRepo = (gitignore = 'ignored.log\ncache/\nnode_modules/\n', ignoreNodeModules = true) => {
    const base = mkdtempSync(join(tmpdir(), 'tg-tree-state-'));
    const nmReal = join(base, 'shared-nm');
    mkdirSync(join(nmReal, 'pkg'), { recursive: true });
    writeFileSync(join(nmReal, 'pkg', 'index.js'), 'export const x = 1;\n');
    const dir = join(base, 'repo');
    mkdirSync(dir, { recursive: true });
    const git = (...a) => execFileSync('git', [...FIXTURE_GIT, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd: dir });
    writeFileSync(join(dir, '.gitignore'), gitignore);
    writeFileSync(join(dir, 'a.txt'), 'a\n');
    git('init', '-q');
    git('add', '-A');
    git('commit', '-qm', 'a');
    if (ignoreNodeModules || existsSync(join(dir, 'node_modules')) === false) {
      symlinkSync(nmReal, join(dir, 'node_modules'), 'dir');
    }
    return { base, dir, nmReal };
  };

  it('changes when a tracked file is edited, a stray file is added, or an ignored file is created', () => {
    const { base, dir } = setupRepo();
    try {
      const created = treeState(dir);
      expect(treeState(dir)).toBe(created);
      writeFileSync(join(dir, 'b.txt'), 'b\n');
      expect(treeState(dir)).not.toBe(created);
      rmSync(join(dir, 'b.txt'));
      writeFileSync(join(dir, 'a.txt'), 'changed\n');
      expect(treeState(dir)).not.toBe(created);
      execFileSync('git', [...FIXTURE_GIT, 'checkout', '--', '.'], { cwd: dir });
      writeFileSync(join(dir, 'ignored.log'), 'dirty\n');
      expect(treeState(dir)).not.toBe(created);
    } finally { rmSync(base, { recursive: true, force: true }); }
  });

  it('restores a left-applied fault, removes stray and ignored residue, and preserves borrowed node_modules even when not gitignored', () => {
    for (const [label, gitignore] of [
      ['gitignored node_modules', 'ignored.log\ncache/\nnode_modules/\n'],
      ['node_modules NOT gitignored', 'ignored.log\ncache/\n'],
    ]) {
      const { base, dir } = setupRepo(gitignore);
      try {
        const stateAtCreation = treeState(dir);
        const t = { iso: { mode: 'worktree', root: dir }, stateAtCreation };
        // Fault left applied + stray untracked file + ignored residue
        writeFileSync(join(dir, 'a.txt'), 'faulted\n');
        writeFileSync(join(dir, 'stray.txt'), 'stray');
        writeFileSync(join(dir, 'ignored.log'), 'residue');
        mkdirSync(join(dir, 'cache'), { recursive: true });
        writeFileSync(join(dir, 'cache', 'temp.dat'), 'data');

        expect(resetCleanTree(t), label).toBe(true);
        expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('a\n');
        expect(existsSync(join(dir, 'stray.txt'))).toBe(false);
        expect(existsSync(join(dir, 'ignored.log'))).toBe(false);
        expect(existsSync(join(dir, 'cache'))).toBe(false);
        expect(existsSync(join(dir, 'node_modules', 'pkg', 'index.js'))).toBe(true);
        expect(treeState(dir)).toBe(stateAtCreation);
      } finally { rmSync(base, { recursive: true, force: true }); }
    }
  });
});

describe('selectCleanCarryTree and Phase 6 fresh re-measure', () => {
  it('allocates a fresh tree for runCarry instead of reusing a primary whose reset failed', () => {
    const primary = { iso: { mode: 'worktree', projectDir: '/primary', root: '/primary' } };
    const fresh = { iso: { mode: 'worktree', projectDir: '/fresh', root: '/fresh' } };
    const clean = selectCleanCarryTree({ iso: primary.iso, primary, primaryState: 'clean', freshTree: () => fresh, reset: () => true });
    expect(clean).toEqual({ tree: primary, iso: primary.iso, fresh: false });

    const dirty = selectCleanCarryTree({ iso: primary.iso, primary, primaryState: 'clean', freshTree: () => fresh, reset: () => false });
    expect(dirty).toEqual({ tree: fresh, iso: fresh.iso, fresh: true });
  });

  it('Phase 6 o.again serial re-measures always get a fresh tree, never reusing a contended tree', async () => {
    const base = mkdtempSync(join(tmpdir(), 'tg-phase6-fresh-'));
    const usedForRemeasure = [];
    const created = [];
    const released = [];
    const makeWorktreeDir = (name) => {
      const dir = join(base, name);
      mkdirSync(join(dir, 'src'), { recursive: true });
      writeFileSync(join(dir, 'src', 'a.mjs'), 'export const a = () => 1;\n');
      writeFileSync(join(dir, 'src', 'b.mjs'), 'export const b = () => 2;\n');
      const git = (...a) => execFileSync('git', [...FIXTURE_GIT, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd: dir });
      git('init', '-q');
      git('add', '-A');
      git('commit', '-qm', 'init');
      return dir;
    };
    try {
      let fanOutCalls = 0;
      const runFor = (label) => async () => {
        if (label === 'primary' || label.startsWith('fan-')) {
          fanOutCalls++;
          await new Promise((r) => setTimeout(r, 40));
          return { run: { outcome: 'timeout', tests: { total: 1, passed: 0, failed: 0 }, assertionFailures: 0, exceptionFailures: 0, durationMs: 40 }, timeouts: 1, failedTests: [], provenance: {} };
        }
        usedForRemeasure.push(label);
        return { run: { outcome: 'fail', tests: { total: 1, passed: 0, failed: 1 }, assertionFailures: 1, exceptionFailures: 0, durationMs: 2 }, timeouts: 0, failedTests: ['test/a.test.mjs::t'], provenance: {} };
      };
      const dir0 = makeWorktreeDir('primary');
      const primary = {
        iso: { mode: 'worktree', projectDir: dir0, root: dir0, cleanup: () => {} },
        isoReal: dir0,
        worker: 0,
        warmOk: false,
        stateAtCreation: treeState(dir0),
        runDefenders: runFor('primary'),
        fatalEditFor: () => '(',
        toRepoPath: (p) => p,
      };
      const freshTree = (worker = 0) => {
        const id = created.length + 1;
        const tag = id === 1 ? 'fan-1' : `fresh-${id}`;
        const dir = makeWorktreeDir(tag);
        const t = {
          tag,
          iso: { mode: 'worktree', projectDir: dir, root: dir, cleanup: () => {} },
          isoReal: dir,
          worker,
          warmOk: false,
          stateAtCreation: treeState(dir),
          runDefenders: runFor(tag),
          fatalEditFor: () => '(',
          toRepoPath: (p) => p,
        };
        created.push(t);
        return t;
      };
      const mkItem = (id, file, find, replace) => ({
        claim: { id, statement: id, severity: 'high', source: { kind: 'spec', ref: 'x' }, defendedBy: ['test/a.test.mjs'] },
        fault: { id: 'F1', file, find, replace, expectHits: 1, occurrence: 1 },
        firstOfClaim: true,
      });
      const faults = [
        mkItem('C-1', 'src/a.mjs', 'export const a = () => 1;', 'export const a = () => 9;'),
        mkItem('C-2', 'src/b.mjs', 'export const b = () => 2;', 'export const b = () => 9;'),
      ];
      const settled = [];
      const baselineCache = new Map([['test/a.test.mjs', { runs: [{ outcome: 'pass', tests: { total: 1, passed: 1, failed: 0 }, assertionFailures: 0, exceptionFailures: 0, durationMs: 1 }], loadMessage: undefined, flakeFinished: false }]]);
      await runScheduledProbes({
        faultWorkers: 2,
        faults,
        scopedClaims: [],
        claims: { claims: [] },
        budgetMs: 1000,
        confirmRuns: 1,
        primary,
        iso: primary.iso,
        primaryState: primary.stateAtCreation,
        freshTree,
        releaseTree: (t) => released.push(t.tag),
        releaseTrees: () => {},
        releaseTreesExcept: () => {},
        endSessionOf: () => {},
        measurements: {},
        prePlanOne: async ({ claim, fault }) => ({ args: { defenders: claim.defendedBy, allTests: claim.defendedBy, confirmRuns: 1, escalate: false, stage: () => {} }, pre: { reuseAsk: false, fullAsk: true }, common: { claim, fault, defenders: claim.defendedBy }, discoveryHashes: {} }),
        finishPlanOne: async (p) => ({
          state: {
            ...p.args,
            ...p.common,
            mutate: true,
            detail: { baselineRuns: baselineCache.get('test/a.test.mjs').runs },
            anchor: { status: 'ok' },
            inputs: { targetHash: 'x', defenderHashes: {}, dependencyHashes: {}, testUniverseHash: 'y', discoveryHashes: {} },
            subject: { kind: 'fault', id: p.common.fault.id, file: p.common.fault.file },
          },
        }),
        planOne: async (p) => p,
        baselineAsks: () => [{ defenders: ['test/a.test.mjs'], asks: [{ reuseAsk: false, fullAsk: true, stage: () => {} }] }],
        baselineCache,
        ensureBaseline: async () => baselineCache.get('test/a.test.mjs'),
        measureBaselineSet: async () => baselineCache.get('test/a.test.mjs'),
        commandTemplate: undefined,
        warmOn: false,
        runner: { name: 'node-test' },
        partitionConfigured: (files) => new Map([[{ name: 'node-test' }, files]]),
        onWarn: () => {},
        settle: (i, r) => settled.push(r),
        failed: (_, err) => ({ verdict: 'unverifiable', error: String(err) }),
        freezeBaselines: () => {},
        onStage: () => {},
      });
      expect(fanOutCalls).toBe(2);
      expect(usedForRemeasure).toEqual(['fresh-2', 'fresh-3']);
      expect(usedForRemeasure).not.toContain('fan-1');
      expect(released).toContain('fresh-2');
      expect(released).toContain('fresh-3');
      expect(settled.every((r) => r.verdict === 'killed' && r.detail?.remeasuredSerially)).toBe(true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

