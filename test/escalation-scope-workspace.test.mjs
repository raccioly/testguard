// @req FR-10
// #261, review round: the scope rule across package boundaries and unreadable
// configuration. A test that reaches the faulted file through a workspace
// package imported by name must be asked (or the whole suite is), and a
// configuration the reader cannot evaluate must give the whole suite, never a
// skipped test. Same spy runner as escalation-scope-engine.test.mjs: the spy
// answers from the file list alone, with the subtle fault applied the test
// named OTHER fails whenever it is part of the run.
import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { probe } from '../src/probe/probe.mjs';
import { RUNNERS } from '../src/probe/runners/index.mjs';
import * as nodeTest from '../src/probe/runners/node-test.mjs';
import { createDiscoveryManifest } from '../src/probe/runners/discovery.mjs';
import { validate } from '../spec/lib/validate.mjs';
import { computeEscalationScope } from '../src/probe/escalation-scope.mjs';
import { FIXTURE_GIT } from './helpers/git.mjs';
import { scaledTimeout } from './helpers/scaled-timeout.mjs';

// Each test makes a git repository and starts a native discovery run: on a loaded machine (the probe measures
// four faults at once) that is longer than the default 5 s, and a test that times out in some runs and fails in
// others makes the defender look flaky.
vi.setConfig({ testTimeout: scaledTimeout(30_000) });

const producedBy = { producer: 'agent', by: 'test' };
const TARGET = 'packages/core/src/f.mjs';
const DEFENDER = 'packages/core/test/f.test.mjs';
const OTHER = 'packages/app/test/other.test.mjs';
const UNRELATED = 'packages/app/test/unrelated.test.mjs';
const SUBTLE = { id: 'SUBTLE', description: 'subtle', faultClass: 'other', file: TARGET, find: '  return x + 1;', replace: '  return x + 1; /* subtle */', producedBy };
const claims = { schemaVersion: 1, claims: [{ id: 'S-1', statement: 'f adds.', source: { kind: 'spec', ref: 'README.md' }, severity: 'high', producedBy, defendedBy: [DEFENDER], faults: [SUBTLE] }] };
const test = (body) => `import test from 'node:test';\n${body}\n`;

/** A two-package workspace: `core` holds the faulted file, `app` uses it by name. */
const workspace = (core = {}, extra = {}) => ({
  'package.json': '{"name":"root","private":true,"type":"module","workspaces":["packages/*"]}\n',
  '.gitignore': '.testguard\nnode_modules\n',
  'packages/core/package.json': JSON.stringify({ name: '@acme/core', version: '1.0.0', type: 'module', main: 'src/index.mjs', ...core }),
  'packages/core/src/index.mjs': "export { f } from './f.mjs';\n",
  [TARGET]: 'export function f(x) {\n  return x + 1;\n}\n',
  [DEFENDER]: test("import { f } from '../src/f.mjs';\ntest('f', () => { f(1); });"),
  'packages/app/package.json': '{"name":"@acme/app","version":"1.0.0","type":"module","dependencies":{"@acme/core":"workspace:*"}}\n',
  'packages/app/src/own.mjs': 'export const own = 1;\n',
  [OTHER]: test("import { f } from '@acme/core';\ntest('uses core by name', () => { f(1); });"),
  [UNRELATED]: test("import { own } from '../src/own.mjs';\ntest('own', () => { own; });"),
  ...extra,
});

const dirs = [];
const keys = [];
let counter = 0;
afterAll(() => { for (const k of keys) delete RUNNERS[k]; for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const testFiles = (dir, rel = '') => readdirSync(join(dir, rel), { withFileTypes: true }).flatMap((e) => {
  const p = rel ? `${rel}/${e.name}` : e.name;
  if (e.name === 'node_modules' || e.name === '.git' || e.name === '.testguard') return [];
  return e.isDirectory() ? testFiles(dir, p) : e.name.endsWith('.test.mjs') ? [p] : [];
});

const INSTALL = [['node_modules/@acme/core', '../../packages/core']]; // what npm and pnpm leave for a workspace package

async function engine(files, { links = INSTALL, ...opts } = {}) {
  const key = `escalation-scope-ws-${++counter}`;
  keys.push(key);
  const dir = mkdtempSync(join(tmpdir(), 'tg-escalation-ws-'));
  dirs.push(dir);
  for (const [p, content] of Object.entries(files)) { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), content); }
  const git = (...args) => { const r = spawnSync('git', [...FIXTURE_GIT, '-c', 'user.email=f@example.invalid', '-c', 'user.name=f', ...args], { cwd: dir, encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr); };
  git('init', '-q'); git('add', '-A'); git('commit', '-q', '-m', 'e');
  for (const [from, to] of links) { mkdirSync(dirname(join(dir, from)), { recursive: true }); symlinkSync(to, join(dir, from), 'dir'); } // installs are untracked, as in a real checkout
  const escalationFiles = [];
  RUNNERS[key] = {
    ...nodeTest,
    name: 'vitest',
    tests: (projectDir) => testFiles(projectDir).sort(),
    check: async () => ({ ok: true, version: '5.1.2', source: 'project' }),
    async discoverTests(o) {
      // A static manifest: native discovery would start a node process per project just to list files this spy already knows.
      return createDiscoveryManifest({ runner: 'vitest', version: '5.1.2', files: testFiles(o.projectDir).sort(), configFiles: [], source: 'native' });
    },
    async run(o) {
      const text = readFileSync(join(o.projectDir, TARGET), 'utf8');
      const subtle = text.includes('subtle');
      const control = text.includes('negative control');
      const wide = o.files.includes(OTHER) && subtle;
      if (subtle && o.files.some((f) => f !== DEFENDER)) escalationFiles.push([...o.files].sort());
      const failed = control ? [`${DEFENDER}::f`] : wide ? [`${OTHER}::f`] : [];
      return { run: { outcome: failed.length ? 'fail' : 'pass', tests: { total: o.files.length, passed: o.files.length - failed.length, failed: failed.length }, assertionFailures: failed.length, exceptionFailures: 0, durationMs: 1 }, timeouts: 0, failedTests: failed, provenance: {} };
    },
  };
  const evidence = await probe({ projectDir: dir, claims, runnerName: key, mode: 'in-place', confirmRuns: 3, budgetMs: 10_000, escalate: true, bail: false, toolVersion: 'test', onWarn: () => {}, ...opts });
  return { evidence, record: evidence.records[0], escalationFiles, errors: validate('evidence', evidence).errors };
}

/** Scoped and whole-suite escalation name the same killers on the same project. */
async function both(files, opts) {
  const scoped = await engine(files, opts);
  const whole = await engine(files, { ...opts, wholeSuiteEscalation: true });
  expect(scoped.errors).toEqual([]);
  expect(whole.errors).toEqual([]);
  expect(scoped.record.verdict).toBe('survived');
  expect(scoped.record.detail.undeclaredKillers).toEqual([`${OTHER}::f`]);
  expect(scoped.record.detail.undeclaredKillers).toEqual(whole.record.detail.undeclaredKillers);
  return { scoped, whole };
}

describe('a workspace package imported by name is followed', () => {
  it('declared in the root workspaces and installed: the test in the other package is asked, the unrelated one is not', async () => {
    const { scoped } = await both(workspace());
    expect(scoped.record.detail.escalationScope).toEqual({ ran: 1, skipped: 1 });
    expect(scoped.escalationFiles[0]).toEqual([OTHER, DEFENDER]);
  });

  it('linked in node_modules with no workspaces field', async () => {
    const { 'package.json': _p, ...rest } = workspace();
    const { scoped } = await both({ 'package.json': '{"name":"root","private":true,"type":"module"}\n', ...rest }, { links: [['node_modules/@acme/core', '../../packages/core']] });
    expect(scoped.record.detail.escalationScope).toEqual({ ran: 1, skipped: 1 });
  });

  it('through `exports` that names source', async () => {
    const { scoped } = await both(workspace({ main: undefined, exports: { '.': './src/index.mjs' } }));
    expect(scoped.record.detail.escalationScope).toEqual({ ran: 1, skipped: 1 });
  });

  it('through an intermediate module of the other package', async () => {
    const files = workspace(undefined, { [OTHER]: test("import { use } from '../src/use.mjs';\ntest('uses core by name', () => { use(1); });"), 'packages/app/src/use.mjs': "import { f } from '@acme/core';\nexport const use = (x) => f(x);\n" });
    const { scoped } = await both(files);
    expect(scoped.record.detail.escalationScope).toEqual({ ran: 1, skipped: 1 });
  });

  it('a package whose entry is a committed build is a different file: the test that imports it is left out', async () => {
    const files = workspace({ main: 'dist/index.mjs' }, { 'packages/core/dist/index.mjs': 'export function f(x) {\n  return x + 1;\n}\n' });
    const result = await engine(files);
    expect(result.errors).toEqual([]);
    // The build holds a copy of the code, not the file the fault is in: running it cannot meet the fault.
    expect(result.record.detail.escalationScope).toEqual({ ran: 0, skipped: 2 });
    expect(result.record.detail.escalationSkipped).toBe('no-test-reaches-target');
  });
});

describe('configuration the reader cannot evaluate gives the whole suite', () => {
  const opaque = (name, content) => async () => {
    const files = workspace(undefined, { [name]: content, [OTHER]: test("import { f } from '@acme/core';\ntest('x', () => { f(1); });") });
    const result = await engine(files);
    expect(result.errors).toEqual([]);
    expect(result.record.detail.escalationScope).toMatchObject({ skipped: 0, fallback: 'closure-indeterminate' });
    expect(result.record.detail.undeclaredKillers).toEqual([`${OTHER}::f`]);
  };
  it('a vite alias map held in a variable', opaque('vite.config.mjs', "const aliases = JSON.parse(process.env.ALIASES ?? '{}');\nexport default { resolve: { alias: aliases } };\n"));
  it('a jest moduleNameMapper built at run time', opaque('jest.config.cjs', "const mapped = Object.fromEntries([['^#sub$', '<rootDir>/x.js']]);\nmodule.exports = { moduleNameMapper: mapped };\n"));
});

describe('the scope rule on a workspace nothing is installed in', () => {
  const lay = (files) => {
    const dir = mkdtempSync(join(tmpdir(), 'tg-escalation-ws-direct-'));
    dirs.push(dir);
    for (const [p, content] of Object.entries(files)) { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), content); }
    return dir;
  };
  const scopeOf = (files) => {
    const dir = lay(files);
    const tests = Object.keys(files).filter((f) => f.endsWith('.test.mjs')).sort();
    return computeEscalationScope({ projectDir: dir, target: TARGET, tests, defenders: [DEFENDER] });
  };

  it('workspace packages named in the root manifest are followed with no install', () => {
    const scope = scopeOf(workspace());
    expect(scope.fallback).toBeUndefined();
    expect(scope.tests).toEqual([OTHER, DEFENDER].sort());
    expect(scope.skippedTests).toEqual([UNRELATED]);
  });

  it('a pnpm workspace file names them too', () => {
    const { 'package.json': _p, ...rest } = workspace();
    const scope = scopeOf({ 'package.json': '{"name":"root","private":true,"type":"module"}\n', 'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n", ...rest });
    expect(scope.fallback).toBeUndefined();
    expect(scope.tests).toContain(OTHER);
  });

  it('a package whose entry is not there (a build that has not run) gives the whole suite', () => {
    const scope = scopeOf(workspace({ main: 'dist/index.mjs' }));
    expect(scope.fallback).toBe('closure-indeterminate');
    expect(scope.skippedTests).toEqual([]);
    expect(scope.tests).toContain(OTHER);
  });

  it('a name no package answers to is not the project: the test is left out', () => {
    const scope = scopeOf(workspace(undefined, { [OTHER]: test("import { f } from 'left-pad';\ntest('x', () => { f; });") }));
    expect(scope.fallback).toBeUndefined();
    expect(scope.skippedTests).toContain(OTHER);
  });

  it('a `#` subpath import that names the file keeps the test; `main` and `imports` in package.json are not setup files', () => {
    const scope = scopeOf({
      'package.json': JSON.stringify({ name: 'r', type: 'module', main: TARGET, imports: { '#f': `./${TARGET}` } }),
      [TARGET]: 'export const f = 1;\n',
      [DEFENDER]: test("import { f } from '../src/f.mjs';\nf;"),
      [OTHER]: test("import { f } from '#f';\nf;"),
      [UNRELATED]: 'export const u = 1;\n',
    });
    expect(scope.fallback).toBeUndefined();
    expect(scope.skippedTests).toEqual([UNRELATED]);
    expect(scope.tests).toContain(OTHER);
  });

  it('a script the `jest` key of package.json loads before every test is setup', () => {
    const scope = scopeOf({
      'package.json': JSON.stringify({ name: 'r', type: 'module', jest: { setupFiles: ['./setup.mjs'] } }),
      'setup.mjs': `import './${TARGET}';\n`,
      [TARGET]: 'export const f = 1;\n',
      [DEFENDER]: test("import { f } from '../src/f.mjs';\nf;"),
      [UNRELATED]: 'export const u = 1;\n',
    });
    expect(scope.fallback).toBe('setup-reaches-target');
  });
});
