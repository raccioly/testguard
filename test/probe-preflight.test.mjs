// @req NFR-03
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// The runner choice is stubbed so a test can say how many times the probe asked for a native discovery,
// the slowest step on a large repository, without a test runner installed in the fixture.
const selectRunner = vi.fn();
vi.mock('../src/probe/runners/index.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, selectRunner: (...args) => selectRunner(...args) };
});

// Counted, not replaced: how many times import discovery ran for the scratch tree.
const discoveries = [];
vi.mock('../src/probe/discover.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, discoverDefendersDetailed: (dir, file, ...rest) => { discoveries.push({ dir, file }); return actual.discoverDefendersDetailed(dir, file, ...rest); } };
});

const { probe } = await import('../src/probe/probe.mjs');
const { PreconditionError } = await import('../src/probe/worktree.mjs');
const { walkCount } = await import('../src/util/glob.mjs');
const { resolveDefenders } = await import('../src/probe/runners/shared.mjs');
const { discoverDefenders } = await import('../src/probe/discover.mjs');
const { FIXTURE_GIT } = await import('./helpers/git.mjs');

const git = (dir, ...args) => execFileSync('git', [...FIXTURE_GIT, ...args], { cwd: dir, timeout: 5000 });

/**
 * A repository of `count` modules. Even ones are defended by a declared glob, odd ones by import discovery.
 * The runner is a small script that reads the report protocol: it passes while the module still says `= 1`.
 */
function repo(count) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-preflight-'));
  mkdirSync(join(dir, 'src')); mkdirSync(join(dir, 'test'));
  const claims = [];
  for (let i = 0; i < count; i += 1) {
    writeFileSync(join(dir, `src/m${i}.mjs`), 'export const value = 1;\n');
    writeFileSync(join(dir, `test/m${i}.test.mjs`), `import { value } from '../src/m${i}.mjs';\n`);
    claims.push({
      id: `PRE-${i}`, statement: `Module ${i} keeps its value.`, source: { kind: 'manual' }, severity: 'low',
      ...(i % 2 === 0 ? { defendedBy: [`test/m${i}.*`] } : {}),
      faults: [{ id: 'F1', description: 'Change value.', faultClass: 'literal-changed', file: `src/m${i}.mjs`, find: 'value = 1', replace: 'value = 2' }],
    });
  }
  writeFileSync(join(dir, 'notes.txt'), 'notes\n');
  writeFileSync(join(dir, 'runner.cjs'), `const fs=require('node:fs');const files=process.argv.slice(2,-1);const results=files.map((f)=>{const src='src/'+f.replace(/^test\\//,'').replace('.test.mjs','.mjs');const pass=fs.readFileSync(src,'utf8').includes('value = 1');return {name:f,assertionResults:[{status:pass?'passed':'failed',fullName:'value',failureMessages:pass?[]:['AssertionError: expected one']}]};});const failed=results.filter((r)=>r.assertionResults[0].status==='failed').length;fs.writeFileSync(process.argv.at(-1),JSON.stringify({success:!failed,numTotalTests:results.length,numPassedTests:results.length-failed,numFailedTests:failed,testResults:results}));`);
  git(dir, 'init', '-q'); git(dir, 'add', '-A');
  git(dir, '-c', 'user.email=fixture@example.invalid', '-c', 'user.name=fixture', 'commit', '-qm', 'fixture');
  return { dir, claims: { schemaVersion: 1, claims } };
}

const options = (r, extra = {}) => ({ projectDir: r.dir, claims: r.claims, mode: 'worktree', runnerCommand: `${JSON.stringify(process.execPath)} runner.cjs {files} {out}`, confirmRuns: 1, budgetMs: 5000, escalate: false, ...extra });
const phasesOf = (events, name) => events.filter((e) => e.phase === name);

describe('the probe pre-flight (#283)', () => {
  let r;
  afterEach(() => { if (r) rmSync(r.dir, { recursive: true, force: true }); r = undefined; });
  beforeEach(() => { selectRunner.mockReset(); discoveries.length = 0; });

  it('builds no watched set when git status shows nothing uncommitted', async () => {
    r = repo(4);
    const events = [];
    const evidence = await probe(options(r, { onPhase: (e) => events.push(e) }));
    expect(evidence.records.map((x) => x.verdict)).toEqual(['killed', 'killed', 'killed', 'killed']);
    // One resolution per fault in the scratch tree, and none for a dirty-file check that had nothing to check.
    expect(phasesOf(events, 'defender-resolution')).toHaveLength(4);
    expect(phasesOf(events, 'dirty-status')).toHaveLength(1);
  }, 20000);

  it('still builds it, once, when something unrelated is uncommitted', async () => {
    r = repo(4);
    writeFileSync(join(r.dir, 'notes.txt'), 'edited\n');
    const events = [];
    await probe(options(r, { onPhase: (e) => events.push(e) }));
    expect(phasesOf(events, 'defender-resolution')).toHaveLength(4 + 1 + 1); // four faults, the early check, the full watched set
  }, 20000);

  it('walks the repository a fixed number of times, however many claims it holds', async () => {
    const walksFor = async (count) => {
      const x = repo(count);
      try {
        writeFileSync(join(x.dir, 'notes.txt'), 'edited\n'); // forces the dirty-file resolution too
        const before = walkCount();
        await probe(options(x));
        return walkCount() - before;
      } finally { rmSync(x.dir, { recursive: true, force: true }); }
    };
    const few = await walksFor(2);
    const many = await walksFor(14);
    expect(few).toBeGreaterThan(0);
    expect(many).toBe(few);
  }, 40000);

  it('resolves exactly the defenders a fresh walk per fault would', async () => {
    r = repo(6);
    writeFileSync(join(r.dir, 'notes.txt'), 'edited\n');
    const evidence = await probe(options(r));
    for (const [i, record] of evidence.records.entries()) {
      const expected = i % 2 === 0 ? resolveDefenders(r.dir, [`test/m${i}.*`]) : discoverDefenders(r.dir, `src/m${i}.mjs`);
      expect(record.defenders.resolved, record.claim.id).toEqual(expected);
      expect(expected, record.claim.id).toEqual([`test/m${i}.test.mjs`]);
    }
  }, 20000);

  it('runs import discovery once per target, however many faults the target has', async () => {
    r = repo(2);
    r.claims.claims[1].faults.push({ id: 'F2', description: 'Change it again.', faultClass: 'literal-changed', file: 'src/m1.mjs', find: 'export const', replace: 'export let' });
    const evidence = await probe(options(r));
    expect(evidence.records.map((x) => `${x.claim.id}/${x.subject.id}`)).toEqual(['PRE-0/F1', 'PRE-1/F1', 'PRE-1/F2']);
    // m0 is declared by glob, so only m1 is discovered, once for its two faults.
    expect(discoveries.filter((d) => d.file === 'src/m1.mjs')).toHaveLength(1);
    expect(evidence.records.filter((x) => x.claim.id === 'PRE-1').every((x) => x.defenders.resolved.join() === 'test/m1.test.mjs')).toBe(true);
  }, 20000);

  describe('refusing a dirty tree', () => {
    it('does not ask the runner to discover tests when a fault target is already known to be dirty', async () => {
      r = repo(4);
      writeFileSync(join(r.dir, 'src/m1.mjs'), 'export const value = 1; // edited\n');
      selectRunner.mockResolvedValue({ error: 'must not be asked' });
      const promise = probe(options(r, { runnerCommand: undefined }));
      await expect(promise).rejects.toThrow(PreconditionError);
      await expect(probe(options(r, { runnerCommand: undefined }))).rejects.toThrow(/src\/m1\.mjs\).*probes HEAD/s);
      expect(selectRunner).not.toHaveBeenCalled();
    });

    it('refuses on one walk of the tree for thirty claims', async () => {
      r = repo(30);
      for (const claim of r.claims.claims) claim.defendedBy = [`test/m${claim.id.slice(4)}.*`]; // every claim declares a glob
      writeFileSync(join(r.dir, 'src/m7.mjs'), 'export const value = 1; // edited\n');
      selectRunner.mockResolvedValue({ error: 'must not be asked' });
      const before = walkCount();
      await expect(probe(options(r, { runnerCommand: undefined }))).rejects.toThrow(/src\/m7\.mjs\).*probes HEAD/s);
      expect(walkCount() - before).toBe(1);
      expect(selectRunner).not.toHaveBeenCalled();
    });

    it('does not ask when a declared defender is dirty either', async () => {
      r = repo(4);
      writeFileSync(join(r.dir, 'test/m2.test.mjs'), "import { value } from '../src/m2.mjs'; // edited\n");
      selectRunner.mockResolvedValue({ error: 'must not be asked' });
      await expect(probe(options(r, { runnerCommand: undefined }))).rejects.toThrow(/test\/m2\.test\.mjs\).*probes HEAD/s);
      expect(selectRunner).not.toHaveBeenCalled();
    });

    it('still asks when the dirty file could be a test only discovery can name', async () => {
      r = repo(4);
      writeFileSync(join(r.dir, 'notes.txt'), 'edited\n');
      selectRunner.mockResolvedValue({ error: 'stubbed discovery' });
      await expect(probe(options(r, { runnerCommand: undefined }))).rejects.toThrow(/test discovery failed \(stubbed discovery\)/);
      expect(selectRunner).toHaveBeenCalledTimes(1);
    });

    it('does not take the early refusal when the run names its commit or ignores dirty files', async () => {
      r = repo(2);
      writeFileSync(join(r.dir, 'src/m1.mjs'), 'export const value = 1; // edited\n');
      const warnings = [];
      const evidence = await probe(options(r, { ignoreDirty: true, onWarn: (m) => warnings.push(m) }));
      expect(evidence.run.repo.ignoredDirty).toEqual(['src/m1.mjs']);
      expect(warnings.some((m) => /uncommitted changes/.test(m))).toBe(true);
    }, 20000);
  });

  it('times each pre-flight phase, and leaves the evidence document as it was', async () => {
    r = repo(2);
    const events = [];
    const evidence = await probe(options(r, { onPhase: (e) => events.push(e) }));
    const names = new Set(events.map((e) => e.phase));
    for (const name of ['dirty-status', 'defender-resolution', 'scratch-tree', 'first-runner']) expect(names.has(name), name).toBe(true);
    expect(events.every((e) => Number.isFinite(e.ms) && e.ms >= 0)).toBe(true);
    expect(JSON.stringify(evidence)).not.toMatch(/scratch-tree|first-runner|dirty-status/);
  }, 20000);

  it('times an extra tree of a fan-out on its own', async () => {
    r = repo(4);
    const events = [];
    await probe(options(r, { faultWorkers: 2, onPhase: (e) => events.push(e) }));
    expect(phasesOf(events, 'scratch-tree')).toHaveLength(1);
    expect(phasesOf(events, 'extra-tree').length).toBeGreaterThanOrEqual(1);
  }, 30000);
});
