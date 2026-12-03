// @req FR-10
// #261, the engine half, with a spy runner that spawns no test process: which
// test files an escalation run is given, and what the record says about it.
// The spy answers from the file list alone: with the subtle fault applied,
// other.test.mjs fails whenever it is part of the run (an undeclared killer).
import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { probe } from '../src/probe/probe.mjs';
import { RUNNERS } from '../src/probe/runners/index.mjs';
import * as nodeTest from '../src/probe/runners/node-test.mjs';
import { createDiscoveryManifest } from '../src/probe/runners/discovery.mjs';
import { validate } from '../spec/lib/validate.mjs';
import { FIXTURE_GIT } from './helpers/git.mjs';
import { scaledTimeout } from './helpers/scaled-timeout.mjs';

// Each test makes a git repository and starts a native discovery run: on a loaded machine (the probe measures
// four faults at once) that is longer than the default 5 s, and a test that times out in some runs and fails in
// others makes the defender look flaky.
vi.setConfig({ testTimeout: scaledTimeout(30_000) });

const producedBy = { producer: 'agent', by: 'test' };
const SUBTLE = { id: 'SUBTLE', description: 'subtle', faultClass: 'other', file: 'src/f.mjs', find: '  return x + 1;', replace: '  return x + 1; /* subtle */', producedBy };
const claims = { schemaVersion: 1, claims: [{ id: 'S-1', statement: 'f adds.', source: { kind: 'spec', ref: 'README.md' }, severity: 'high', producedBy, defendedBy: ['test/f.test.mjs'], faults: [SUBTLE] }] };
const importing = (name, from) => `import test from 'node:test';\nimport { ${name} } from '${from}';\ntest('${name}', () => { ${name}(1); });\n`;
const BASE = {
  'package.json': '{"name":"e","private":true,"type":"module"}\n',
  '.gitignore': '.testguard\n',
  'src/f.mjs': 'export function f(x) {\n  return x + 1;\n}\n',
  'src/g.mjs': 'export function g(x) {\n  return x + 2;\n}\n',
  'test/f.test.mjs': importing('f', '../src/f.mjs'),
  'test/other.test.mjs': importing('f', '../src/f.mjs'),
  'test/unrelated.test.mjs': importing('g', '../src/g.mjs'),
  'test/spawns.test.mjs': "import test from 'node:test';\nimport { spawnSync } from 'node:child_process';\ntest('spawns', () => { spawnSync('node', ['--version']); });\n",
};
const dirs = [];
const keys = [];
let counter = 0;
afterAll(() => { for (const k of keys) delete RUNNERS[k]; for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

async function engine(files, opts = {}) {
  const key = `escalation-scope-spy-${++counter}`;
  keys.push(key);
  const dir = mkdtempSync(join(tmpdir(), 'tg-escalation-scope-'));
  dirs.push(dir);
  for (const [p, content] of Object.entries(files)) { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), content); }
  const git = (...args) => { const r = spawnSync('git', [...FIXTURE_GIT, '-c', 'user.email=f@example.invalid', '-c', 'user.name=f', ...args], { cwd: dir, encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr); };
  git('init', '-q'); git('add', '-A'); git('commit', '-q', '-m', 'e');
  const escalationFiles = [];
  RUNNERS[key] = {
    ...nodeTest,
    name: 'vitest',
    tests: (projectDir) => Object.keys(files).filter((f) => f.startsWith('test/') && f.endsWith('.test.mjs')).sort().filter((f) => f.length > 0 && projectDir.length > 0),
    check: async () => ({ ok: true, version: '5.1.2', source: 'project' }),
    async discoverTests(o) {
      // A static manifest: native discovery would start a node process per project just to list files this spy already knows.
      return createDiscoveryManifest({ runner: 'vitest', version: '5.1.2', files: Object.keys(files).filter((f) => f.startsWith('test/') && f.endsWith('.test.mjs')).sort(), configFiles: [], source: 'native' });
    },
    async run(o) {
      const text = readFileSync(join(o.projectDir, 'src/f.mjs'), 'utf8');
      const subtle = text.includes('subtle');
      const control = text.includes('negative control'); // the file replaced by something that cannot load: the defenders fail
      const wide = o.files.includes('test/other.test.mjs') && subtle;
      if (subtle && o.files.some((f) => !f.includes('f.test'))) escalationFiles.push([...o.files].sort());
      const failed = control ? ['test/f.test.mjs::f'] : wide ? ['test/other.test.mjs::f'] : [];
      return { run: { outcome: failed.length ? 'fail' : 'pass', tests: { total: o.files.length, passed: o.files.length - failed.length, failed: failed.length }, assertionFailures: failed.length, exceptionFailures: 0, durationMs: 1 }, timeouts: 0, failedTests: failed, provenance: {} };
    },
  };
  const evidence = await probe({ projectDir: dir, claims, runnerName: key, mode: 'in-place', confirmRuns: 3, budgetMs: 10_000, escalate: true, bail: false, toolVersion: 'test', onWarn: () => {}, ...opts });

  return { evidence, record: evidence.records[0], escalationFiles, errors: validate('evidence', evidence).errors };
}

describe('escalation runs the tests that can reach the fault', () => {
  it('keeps the defenders, the tests whose closure holds the file and the ones that could reach it another way; names the same killers as the whole suite', async () => {
    const scoped = await engine(BASE);
    expect(scoped.errors).toEqual([]);
    expect(scoped.escalationFiles[0]).toEqual(['test/f.test.mjs', 'test/other.test.mjs', 'test/spawns.test.mjs']);
    expect(scoped.record.detail.escalationScope).toEqual({ ran: 2, skipped: 1 });
    const whole = await engine(BASE, { wholeSuiteEscalation: true });
    expect(whole.errors).toEqual([]);
    expect(whole.escalationFiles[0]).toEqual(['test/f.test.mjs', 'test/other.test.mjs', 'test/spawns.test.mjs', 'test/unrelated.test.mjs']);
    expect(whole.record.detail.escalationScope).toBeUndefined();
    expect(whole.evidence.run.escalationScope).toBe('whole-suite');
    expect(scoped.evidence.run.escalationScope).toBeUndefined();
    expect(scoped.record.detail.undeclaredKillers).toEqual(['test/other.test.mjs::f']);
    expect(scoped.record.detail.undeclaredKillers).toEqual(whole.record.detail.undeclaredKillers);
  });

  it('falls back to the whole suite when a closure cannot be followed (a computed import)', async () => {
    const result = await engine({ ...BASE, 'test/dynamic.test.mjs': "import test from 'node:test';\nconst name = './x' + Math.random();\ntest('dynamic', async () => { await import(name); });\n" });
    expect(result.errors).toEqual([]);
    expect(result.escalationFiles[0]).toHaveLength(5);
    expect(result.record.detail.escalationScope).toEqual({ ran: 4, skipped: 0, fallback: 'closure-indeterminate' });
    expect(result.record.detail.undeclaredKillers).toEqual(['test/other.test.mjs::f']);
  });

  it('asks nobody when no test other than the defenders can run the file, and says so', async () => {
    const { 'test/other.test.mjs': _o, 'test/spawns.test.mjs': _s, ...rest } = BASE;
    const result = await engine(rest);
    expect(result.errors).toEqual([]);
    expect(result.escalationFiles).toEqual([]);
    expect(result.record.verdict).toBe('survived');
    expect(result.record.detail.escalated).toBeUndefined();
    expect(result.record.detail.escalationSkipped).toBe('no-test-reaches-target');
    expect(result.record.detail.escalationScope).toEqual({ ran: 0, skipped: 1 });
  });
});
