// @req FR-10
// #261, review round: a run that stops at its first failing test can exit red with
// a report that holds no failing test (vitest does, when tests that run at the same
// time are still in flight). It is neither a kill nor a pass. The fault is measured
// again with every test, and if the runs still disagree the record that results is
// one the evidence writer accepts.
import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { probe } from '../src/probe/probe.mjs';
import { classify } from '../src/probe/classify.mjs';
import { hasUnnamedBailedFailure } from '../src/probe/kill-kind.mjs';
import { RUNNERS } from '../src/probe/runners/index.mjs';
import * as nodeTest from '../src/probe/runners/node-test.mjs';
import { createDiscoveryManifest } from '../src/probe/runners/discovery.mjs';
import { writeSpecDoc } from '../src/evidence/writer.mjs';
import { validate } from '../spec/lib/validate.mjs';
import { FIXTURE_GIT } from './helpers/git.mjs';

const run = (outcome, assertionFailures, exceptionFailures, extra = {}) => ({ outcome, tests: { total: 3, passed: 3 - assertionFailures - exceptionFailures, failed: assertionFailures + exceptionFailures }, assertionFailures, exceptionFailures, durationMs: 1, ...extra });
const kill = (extra) => run('fail', 1, 0, extra);
const unnamed = (extra) => run('fail', 0, 0, extra);
const pass = () => run('pass', 0, 0);

describe('the mix', () => {
  it('a bailed red run with no failing test is found; a kill, a pass and an unbailed one are not', () => {
    expect(hasUnnamedBailedFailure([kill({ bailed: true }), unnamed({ bailed: true })])).toBe(true);
    expect(hasUnnamedBailedFailure([kill({ bailed: true }), kill({ bailed: true })])).toBe(false);
    expect(hasUnnamedBailedFailure([pass(), kill({ bailed: true })])).toBe(false);
    expect(hasUnnamedBailedFailure([unnamed()])).toBe(false);
    expect(hasUnnamedBailedFailure([run('pass', 0, 0, { bailed: true })])).toBe(false);
    expect(hasUnnamedBailedFailure(undefined)).toBe(false);
  });

  it('is inconsistent-probe: it is not a kill and not a pass', () => {
    const base = { defenders: ['t'], anchor: { status: 'ok' }, baselineRuns: [pass(), pass(), pass()], confirmRuns: 3 };
    expect(classify({ ...base, probeRuns: [kill(), unnamed(), unnamed()] })).toEqual({ verdict: 'flaky-defender', reason: 'inconsistent-probe' });
    expect(classify({ ...base, probeRuns: [unnamed(), unnamed(), unnamed()] })).toEqual({ verdict: 'flaky-defender', reason: 'inconsistent-probe' });
  });
});

const producedBy = { producer: 'agent', by: 'test' };
const FAULT = { id: 'F1', description: 'f', faultClass: 'other', file: 'src/f.mjs', find: '  return x + 1;', replace: '  return x + 2;', producedBy };
const claims = { schemaVersion: 1, claims: [{ id: 'S-1', statement: 'f adds.', source: { kind: 'spec', ref: 'README.md' }, severity: 'high', producedBy, defendedBy: ['test/f.test.mjs'], faults: [FAULT] }] };
const dirs = [];
const keys = [];
let counter = 0;
afterAll(() => { for (const k of keys) delete RUNNERS[k]; for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

/** A spy runner: with the fault applied, `answer(index, bail)` says how that probe run ends. */
async function engine(answer) {
  const key = `unnamed-bailed-${++counter}`;
  keys.push(key);
  const dir = mkdtempSync(join(tmpdir(), 'tg-unnamed-'));
  dirs.push(dir);
  const files = { 'package.json': '{"name":"e","private":true,"type":"module"}\n', '.gitignore': '.testguard\n', 'src/f.mjs': 'export function f(x) {\n  return x + 1;\n}\n', 'test/f.test.mjs': "import test from 'node:test';\nimport { f } from '../src/f.mjs';\ntest('f', () => { f(1); });\n" };
  for (const [p, content] of Object.entries(files)) { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), content); }
  const git = (...args) => { const r = spawnSync('git', [...FIXTURE_GIT, '-c', 'user.email=f@example.invalid', '-c', 'user.name=f', ...args], { cwd: dir, encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr); };
  git('init', '-q'); git('add', '-A'); git('commit', '-q', '-m', 'e');
  let faulted = 0;
  RUNNERS[key] = {
    ...nodeTest,
    name: 'vitest',
    tests: () => ['test/f.test.mjs'],
    check: async () => ({ ok: true, version: '5.1.2', source: 'project' }),
    async discoverTests(o) {
      const m = await nodeTest.discoverTests(o);
      return createDiscoveryManifest({ runner: 'vitest', version: '5.1.2', files: m.files, configFiles: m.configFiles, source: m.source, projects: m.projects });
    },
    async run(o) {
      const text = readFileSync(join(o.projectDir, 'src/f.mjs'), 'utf8');
      const control = text.includes('negative control');
      if (!text.includes('x + 2') && !control) return { run: pass(), timeouts: 0, failedTests: [], provenance: {} };
      const result = control ? kill() : answer(faulted++, o.bail === true);
      if (o.bail === true) result.bailed = true;
      return { run: result, timeouts: 0, failedTests: result.assertionFailures ? ['test/f.test.mjs::f'] : [], provenance: {} };
    },
  };
  const evidence = await probe({ projectDir: dir, claims, runnerName: key, mode: 'in-place', confirmRuns: 3, budgetMs: 10_000, escalate: false, bail: true, toolVersion: 'test', onWarn: () => {} });
  return { evidence, record: evidence.records[0], dir };
}

describe('a bailed run that names no failure', () => {
  it('is measured again with every test, and the kill those runs show is the verdict', async () => {
    // The first run stops with no failure in its report; run without bail, every run names its failure.
    const { evidence, record } = await engine((index, bail) => (bail && index === 0 ? unnamed() : kill()));
    expect(record.verdict).toBe('killed');
    expect(evidence.run.measurements.bailReruns).toBe(1);
    expect(validate('evidence', evidence).errors).toEqual([]);
  });

  it('when the runs still disagree the record is flaky-defender / inconsistent-probe, and the writer writes it', async () => {
    // Red with nothing to point at, with or without bail: a kill, then two runs that name no failure.
    const { evidence, record, dir } = await engine((index) => (index % 3 === 0 ? kill() : unnamed()));
    expect(record.verdict).toBe('flaky-defender');
    expect(record.detail.reason).toBe('inconsistent-probe');
    expect(record.detail.probeRuns.some((x) => x.outcome === 'pass')).toBe(false);
    expect(validate('evidence', evidence).errors).toEqual([]);
    const target = join(dir, 'out', 'evidence.json');
    expect(() => writeSpecDoc('evidence', target, evidence)).not.toThrow();
    expect(JSON.parse(readFileSync(target, 'utf8')).records[0].detail.reason).toBe('inconsistent-probe');
  });
});
