// The fast path through the command (issue #270): the default width comes
// from the machine and is recorded; a partial run reuses the last full probe;
// `--changed auto` with no base probes everything instead of nothing.
import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withScratchBase } from '../src/scratch-dir.mjs';
import { probeCommand } from '../src/commands/probe.mjs';
import { partialBudgetProject } from './helpers/partial-budget-project.mjs';
import { computeStatus } from '../src/status/status.mjs';

const base = { confirm: '3', budget: '20000', workers: '1', runner: 'node-test', severity: 'low', quiet: true, progress: 'none', 'no-escalate': true };
const run = async (project, values, deps = {}) => {
  const out = []; const err = [];
  const code = await probeCommand({ projectDir: project.dir, values: { ...base, ...values }, version: '0.0.0-test' }, { out: (l) => out.push(l), err: (l) => err.push(l) }, deps);
  return { code, out, err };
};
const evidenceAt = (project, name) => JSON.parse(readFileSync(join(project.dir, '.testguard', name), 'utf8'));

describe('the CLI default width', () => {
  it('is automatic, from the CPUs, and the evidence says so', async () => {
    const saved = process.env.TESTGUARD_FAULT_WORKERS;
    delete process.env.TESTGUARD_FAULT_WORKERS;
    const project = partialBudgetProject();
    try {
      const r = await run(project, { claim: ['C1', 'C2'] }, { cpus: 4 });
      expect(r.code, r.err.join('\n')).toBe(0);
      const doc = evidenceAt(project, 'evidence-partial.json');
      expect(doc.run.faultWorkersSource).toBe('auto');
      expect(doc.run.cpus).toBe(4);
      // 4 CPUs → 2 at once, unless other runners were busy and it halved.
      expect([2, undefined]).toContain(doc.run.faultWorkers);
      expect(doc.records.map((rec) => rec.verdict)).toEqual(['killed', 'killed']);
    } finally {
      if (saved !== undefined) process.env.TESTGUARD_FAULT_WORKERS = saved;
      rmSync(project.dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('--serial is one fault at a time, says so, and status says what that costs', async () => {
    const project = partialBudgetProject();
    try {
      const r = await run(project, { serial: true, quiet: false }, { cpus: 16 });
      expect(r.code).toBe(0);
      const doc = evidenceAt(project, 'evidence.json');
      expect(doc.run.faultWorkersSource).toBe('serial');
      expect(doc.run.faultWorkers).toBeUndefined();
      expect(doc.run.cpus).toBeUndefined();
      // The end of the run and the status document both name the faster command.
      expect(r.out.join('\n')).toMatch(/speed {5}The last probe ran with --serial on a machine with 16 CPUs.* → testguard probe/);
      // A private scratch root: status counts left-over scratch entries under the shared temp dir, where a test running beside this one may hold one for a moment.
      const scratch = mkdtempSync(join(tmpdir(), 'tg-status-scratch-'));
      let status;
      try { status = withScratchBase(scratch, () => computeStatus({ projectDir: project.dir, toolVersion: '0.0.0-test', cpus: 16 })); } finally { rmSync(scratch, { recursive: true, force: true }); }
      expect(status.advice).toEqual([expect.objectContaining({ id: 'serial-on-multicore', command: 'testguard probe' })]);
    } finally { rmSync(project.dir, { recursive: true, force: true }); }
  }, 60_000);
});

describe('a partial run reuses the last full probe', () => {
  it('--claim carries the canonical verdicts forward after one live baseline', async () => {
    const project = partialBudgetProject();
    try {
      const full = await run(project, {});
      expect(full.code, full.err.join('\n')).toBe(0);
      const canonical = evidenceAt(project, 'evidence.json');
      const partial = await run(project, { claim: ['C2', 'C3'] });
      expect(partial.code).toBe(0);
      // The run converges into the canonical file (#293); its two selected records are the reused ones.
      const doc = evidenceAt(project, 'evidence.json');
      const selected = doc.records.filter((rec) => ['C2', 'C3'].includes(rec.claim.id));
      expect(selected.map((rec) => [rec.reusedFrom, rec.carried])).toEqual([[canonical.run.id, undefined], [canonical.run.id, undefined]]);
      expect(doc.records.filter((rec) => rec.carried).length).toBe(doc.records.length - 2);
      // One live run of each defender set licensed the carry-forward; no fault was applied.
      expect(doc.run.measurements.runnerInvocations).toBe(2);
      expect(doc.run.measurements.reuseBaselineRuns).toBe(2);
    } finally { rmSync(project.dir, { recursive: true, force: true }); }
  }, 60_000);

  it('--no-reuse reads neither file', async () => {
    const project = partialBudgetProject();
    try {
      await run(project, {});
      await run(project, { claim: ['C1'], 'no-reuse': true });
      expect(evidenceAt(project, 'evidence-partial.json').records[0].reusedFrom).toBeUndefined();
    } finally { rmSync(project.dir, { recursive: true, force: true }); }
  }, 60_000);
});

describe('--changed auto', () => {
  // CI variables name a base too; these tests are about a repository alone.
  const CI_VARS = ['GITHUB_BASE_REF', 'CI_MERGE_REQUEST_DIFF_BASE_SHA', 'CI_MERGE_REQUEST_TARGET_BRANCH_NAME'];
  const withEnv = async (env, body) => {
    const saved = Object.fromEntries(CI_VARS.map((k) => [k, process.env[k]]));
    for (const k of CI_VARS) delete process.env[k];
    Object.assign(process.env, env);
    try { return await body(); } finally {
      for (const k of CI_VARS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    }
  };

  it('a CI base that does not resolve here is a full probe with the fix named, never exit 2', async () => {
    const project = partialBudgetProject();
    try {
      await withEnv({ GITHUB_BASE_REF: 'main' }, async () => {
        const r = await run(project, { changed: 'auto' });
        expect(r.code, r.err.join('\n')).toBe(0);
        expect(r.err.join('\n')).toMatch(/--changed auto: origin\/main \(GITHUB_BASE_REF\) does not resolve here, so every claim is probed; fetch it/);
        expect(evidenceAt(project, 'evidence.json').records).toHaveLength(4);
      });
    } finally { rmSync(project.dir, { recursive: true, force: true }); }
  }, 60_000);

  it('with no base to compare against, probes every claim and says so: never a skip', async () => withEnv({}, async () => {
    const project = partialBudgetProject();
    try {
      const r = await run(project, { changed: 'auto' });
      expect(r.code).toBe(0);
      expect(r.err.join('\n')).toMatch(/--changed auto: no base to compare against .* so every claim is probed/);
      expect(evidenceAt(project, 'evidence.json').records).toHaveLength(4);
    } finally { rmSync(project.dir, { recursive: true, force: true }); }
  }), 60_000);
});

describe('an --out file this TestGuard cannot read (#301)', () => {
  it('is re-measured and replaced, never a refusal', async () => {
    const project = partialBudgetProject();
    try {
      const full = await run(project, {});
      expect(full.code).toBe(0);
      // What a 0.23 fan-out wrote: a kill with no run measured alone, which this validator refuses.
      const doc = evidenceAt(project, 'evidence.json');
      doc.run.faultWorkers = 2;
      for (const record of doc.records) for (const r of record.detail.probeRuns ?? []) delete r.alone;
      writeFileSync(join(project.dir, '.testguard', 'evidence.json'), JSON.stringify(doc));
      const again = await run(project, {});
      expect(again.code).toBe(0);
      expect(again.err.join('\n')).toMatch(/cannot be read as evidence by this TestGuard .*fault fan-out needs at least one probe run measured alone.*measured again/);
      expect(evidenceAt(project, 'evidence.json').run.reuse.reused).toBe(0);
    } finally { rmSync(project.dir, { recursive: true, force: true }); }
  }, 60_000);

  // Regression guard (#301, section 3): readReuseSources already treats an unreadable file as nothing to reuse, so this
  // passes today. It pins the same behavior for an --out file the user names, not only the default evidence path.
  it('an --out file named by the user is re-measured and replaced the same way', async () => {
    const project = partialBudgetProject();
    const out = join(project.dir, 'custom-evidence.json');
    try {
      const full = await run(project, { out });
      expect(full.code, full.err.join('\n')).toBe(0);
      const doc = JSON.parse(readFileSync(out, 'utf8'));
      doc.run.faultWorkers = 2;
      for (const record of doc.records) for (const r of record.detail.probeRuns ?? []) delete r.alone;
      writeFileSync(out, JSON.stringify(doc));
      const again = await run(project, { out });
      expect(again.code, again.err.join('\n')).toBe(0);
      expect(again.err.join('\n')).toMatch(/cannot be read as evidence by this TestGuard .*fault fan-out needs at least one probe run measured alone.*measured again/);
      expect(JSON.parse(readFileSync(out, 'utf8')).run.reuse.reused).toBe(0);
    } finally { rmSync(project.dir, { recursive: true, force: true }); }
  }, 60_000);
});
