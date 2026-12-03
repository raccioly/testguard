// @req FR-10
// #261: which tests an escalation run is given. The rule is pure (closures and
// sources are injected); the project-level function is checked against real files.
import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { REACHES_WITHOUT_IMPORT, computeEscalationScope, escalationScope, setupFilesOf } from '../src/probe/escalation-scope.mjs';

const complete = (...files) => ({ complete: true, files });
const rule = (extra = {}) => escalationScope({
  target: 'src/f.mjs',
  tests: ['test/a.test.mjs', 'test/b.test.mjs', 'test/c.test.mjs'],
  defenders: ['test/a.test.mjs'],
  closureOf: (file) => ({ 'test/a.test.mjs': complete('test/a.test.mjs'), 'test/b.test.mjs': complete('test/b.test.mjs', 'src/f.mjs'), 'test/c.test.mjs': complete('test/c.test.mjs', 'src/g.mjs') })[file],
  sourceOf: () => 'const x = 1;\n',
  ...extra,
});

describe('the scope of an escalation', () => {
  it('keeps the declared defenders and the tests whose closure holds the target, and skips the rest', () => {
    expect(rule()).toMatchObject({ tests: ['test/a.test.mjs', 'test/b.test.mjs'], ran: 1, skipped: 1, skippedTests: ['test/c.test.mjs'] });
    expect(rule().fallback).toBeUndefined();
  });
  it('keeps a declared defender whose closure does not hold the target (the author said it defends the claim)', () => {
    expect(rule().tests).toContain('test/a.test.mjs');
  });
  it('is the whole suite when any test closure cannot be followed', () => {
    const scope = rule({ closureOf: (file) => (file === 'test/c.test.mjs' ? { complete: false, files: [] } : complete('src/f.mjs')) });
    expect(scope).toMatchObject({ tests: ['test/a.test.mjs', 'test/b.test.mjs', 'test/c.test.mjs'], ran: 2, skipped: 0, fallback: 'closure-indeterminate' });
  });
  it('is the whole suite when a test is not JavaScript or TypeScript', () => {
    expect(rule({ tests: ['test/a.test.mjs', 'test/test_b.py'] })).toMatchObject({ ran: 1, skipped: 0, fallback: 'non-js-test' });
  });
  it('is the whole suite when the target is not JavaScript or TypeScript, or the runner is a custom command', () => {
    expect(rule({ target: 'src/f.py' })).toMatchObject({ skipped: 0, fallback: 'target-not-js' });
    expect(rule({ commandRunner: true })).toMatchObject({ skipped: 0, fallback: 'runner-command' });
  });
  it('is the whole suite when what the runner loads before every test can reach the target', () => {
    const closureOf = (file) => (file === 'setup.mjs' ? complete('setup.mjs', 'src/f.mjs') : complete(file));
    expect(rule({ closureOf, setupFiles: ['setup.mjs'] })).toMatchObject({ skipped: 0, fallback: 'setup-reaches-target' });
    expect(rule({ closureOf: (file) => (file === 'setup.mjs' ? { complete: false, files: [] } : complete(file)), setupFiles: ['setup.mjs'] })).toMatchObject({ fallback: 'closure-indeterminate' });
  });
  it('keeps a test whose closure can reach the target without importing it', () => {
    const scope = rule({ sourceOf: (file) => (file === 'test/c.test.mjs' ? "import { spawnSync } from 'node:child_process';\n" : '') });
    expect(scope.tests).toEqual(['test/a.test.mjs', 'test/b.test.mjs', 'test/c.test.mjs']);
    expect(scope.skipped).toBe(0);
  });
  it('recognizes the ways a module reaches a file it does not import', () => {
    for (const text of ["import { spawn } from 'node:child_process'", 'readFileSync(path)', 'await fs.readFile(path)', 'new Function(code)', 'eval(text)', "createRequire(import.meta.url)", "import.meta.glob('./*.js')", 'new Worker(url)', "require.resolve('./f')"]) expect(REACHES_WITHOUT_IMPORT.test(text), text).toBe(true);
    for (const text of ["import { f } from './f.mjs'", 'const exec = 1;', 'const x = await import(`./${name}.mjs`);']) expect(REACHES_WITHOUT_IMPORT.test(text), text).toBe(false);
  });
});

const dirs = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
function project(files) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-escalation-scope-unit-'));
  dirs.push(dir);
  for (const [p, content] of Object.entries(files)) { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), content); }
  return dir;
}
const TESTS = ['test/a.test.mjs', 'test/barrel.test.mjs', 'test/chain.test.mjs', 'test/unrelated.test.mjs'];
const FILES = {
  'package.json': '{"name":"p","private":true,"type":"module"}\n',
  'src/f.mjs': 'export const f = (x) => x + 1;\n',
  'src/g.mjs': 'export const g = (x) => x + 2;\n',
  'src/index.mjs': "export * from './f.mjs';\n",
  'src/chain.mjs': "import { f } from './f.mjs';\nexport const twice = (x) => f(f(x));\n",
  'test/a.test.mjs': "import { f } from '../src/f.mjs';\nf(1);\n",
  'test/barrel.test.mjs': "import { f } from '../src/index.mjs';\nf(1);\n",
  'test/chain.test.mjs': "import { twice } from '../src/chain.mjs';\ntwice(1);\n",
  'test/unrelated.test.mjs': "import { g } from '../src/g.mjs';\ng(1);\n",
};

describe('the scope of an escalation in a project', () => {
  it('follows barrels and chains of imports to the target, and leaves out a test that cannot load it', () => {
    const dir = project(FILES);
    const scope = computeEscalationScope({ projectDir: dir, target: 'src/f.mjs', tests: TESTS, defenders: ['test/a.test.mjs'] });
    expect(scope).toMatchObject({ tests: ['test/a.test.mjs', 'test/barrel.test.mjs', 'test/chain.test.mjs'], ran: 2, skipped: 1, skippedTests: ['test/unrelated.test.mjs'] });
    expect(scope.fallback).toBeUndefined();
  });
  it('is the whole suite when a test imports by a computed name', () => {
    const dir = project({ ...FILES, 'test/dynamic.test.mjs': 'const name = "./x" + Date.now();\nawait import(name);\n' });
    expect(computeEscalationScope({ projectDir: dir, target: 'src/f.mjs', tests: [...TESTS, 'test/dynamic.test.mjs'], defenders: ['test/a.test.mjs'] })).toMatchObject({ ran: 4, skipped: 0, fallback: 'closure-indeterminate' });
  });
  it('is the whole suite when a setup file named in the configuration loads the target', () => {
    const dir = project({ ...FILES, 'vitest.config.mjs': "export default { test: { setupFiles: ['./setup.mjs'] } };\n", 'setup.mjs': "import './src/f.mjs';\n" });
    expect(setupFilesOf(dir)).toEqual(['setup.mjs', 'vitest.config.mjs']);
    expect(computeEscalationScope({ projectDir: dir, target: 'src/f.mjs', tests: TESTS, defenders: ['test/a.test.mjs'] })).toMatchObject({ ran: 3, skipped: 0, fallback: 'setup-reaches-target' });
  });
  it('names the setup files in a package.json jest block too', () => {
    const dir = project({ ...FILES, 'package.json': '{"name":"p","jest":{"setupFilesAfterEnv":["<rootDir>/jest.setup.js"]}}\n', 'jest.setup.js': 'globalThis.x = 1;\n' });
    expect(setupFilesOf(dir)).toEqual(['jest.setup.js']);
    expect(computeEscalationScope({ projectDir: dir, target: 'src/f.mjs', tests: TESTS, defenders: ['test/a.test.mjs'] }).skipped).toBe(1);
  });
});
