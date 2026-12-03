// @req FR-10
// #260: the long-lived vitest itself, against real vitest in small projects.
// Every warm run is compared with a fresh process on the same files: the
// failed tests must be the same, whatever was edited, restored or edited again
// in between. Each project is its own temp directory; the tests run side by side.
import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { run } from '../src/probe/runners/vitest.mjs';
import { createWarmSession } from '../src/probe/runners/vitest-warm.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = 'export function f(x) {\n  return x + 1;\n}\nexport function g(x) {\n  return x + 2;\n}\n';
const TEST = "import { test, expect } from 'vitest';\nimport { f, g } from '../src/f.mjs';\ntest('f', () => { expect(f(1)).toBe(2); });\ntest('g', () => { expect(g(1)).toBe(3); });\n";
const dirs = [];
const sessions = [];
afterAll(() => { for (const s of sessions) s.dispose(); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function project(extra = {}, { linked = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-warm-server-'));
  dirs.push(dir);
  const files = { 'package.json': '{"name":"w","private":true,"type":"module"}\n', 'test/a.test.mjs': TEST, ...extra };
  if (!linked) files['src/f.mjs'] = SOURCE;
  for (const [p, content] of Object.entries(files)) { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), content); }
  if (linked) { mkdirSync(join(dir, 'lib')); writeFileSync(join(dir, 'lib/f.mjs'), SOURCE); mkdirSync(join(dir, 'src')); symlinkSync('../lib/f.mjs', join(dir, 'src/f.mjs')); }
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir');
  return dir;
}
const sha = (content) => createHash('sha256').update(content).digest('hex');
const session = (dir, env) => { const s = createWarmSession({ projectDir: dir, env }); sessions.push(s); return s; };
const base = (dir, extra) => ({ projectDir: dir, files: ['test/a.test.mjs'], budgetMs: 60_000, serial: true, workers: 1, ...extra });
const warmRun = (dir, s, content, extra = {}) => run(base(dir, { warm: { session: s, target: { file: 'src/f.mjs', sha256: sha(content) } }, ...extra }));
const freshRun = (dir) => run(base(dir));
const shape = (result) => ({ outcome: result.run.outcome, failed: result.failedTests.map((t) => t.split('::')[1]).sort(), tests: result.run.tests });
const edit = (dir, content, file = 'src/f.mjs') => writeFileSync(join(dir, file), content);

describe('a warm run is a fresh run', () => {
  it.concurrent('after an edit, a restore, and another edit of the same file (the module is in vitest\'s cache from another process)', async () => {
    const dir = project();
    const s = session(dir);
    const A = SOURCE.replace('x + 1', 'x + 9');
    const B = SOURCE.replace('x + 2', 'x * 7');
    edit(dir, A);
    expect(shape(await freshRun(dir)).failed).toEqual(['f']); // fills vitest's on-disk cache with A
    for (const [label, content, failed] of [['A', A, ['f']], ['restored', SOURCE, []], ['B', B, ['g']], ['restored again', SOURCE, []], ['A again', A, ['f']]]) {
      edit(dir, content);
      const warm = await warmRun(dir, s, content);
      expect(warm.warm, label).toBe(true);
      expect(shape(warm), label).toEqual(shape(await freshRun(dir)));
      expect(shape(warm).failed, label).toEqual(failed);
    }
    expect(s.started).toBe(1);
  }, 120_000);

  it.concurrent('when the fault is written through a symlink to the file vite loaded', async () => {
    const dir = project({}, { linked: true });
    const s = session(dir);
    const A = SOURCE.replace('x + 1', 'x + 9');
    for (const [label, content, failed] of [['clean', SOURCE, []], ['through the link', A, ['f']], ['restored', SOURCE, []]]) {
      edit(dir, content, 'src/f.mjs'); // the link: written through to lib/f.mjs
      const warm = await warmRun(dir, s, content);
      expect(warm.warm, label).toBe(true);
      expect(shape(warm).failed, label).toEqual(failed);
      expect(shape(warm), label).toEqual(shape(await freshRun(dir)));
    }
  }, 120_000);

  it.concurrent('and a module that the run could not have refreshed is never used', async () => {
    const dir = project({ 'test/a.test.mjs': `${TEST}import { appendFileSync } from 'node:fs';\nappendFileSync(new URL('../ran.log', import.meta.url), 'x');\n` });
    const s = session(dir, { TESTGUARD_WARM_TEST_SKIP_INVALIDATION: '1' }); // test seam: the process skips every invalidation
    expect((await warmRun(dir, s, SOURCE)).warm).toBe(true);
    const A = SOURCE.replace('x + 1', 'x + 9');
    edit(dir, A);
    const stale = await warmRun(dir, s, A);
    expect(stale).toEqual({ warmFailed: 'stale-module' });
    expect(s.alive).toBe(false); // ended: the next run starts another
    // Refused before the run, not after it: the tests never ran on the stale module.
    expect(readFileSync(join(dir, 'ran.log'), 'utf8')).toBe('x');
  }, 120_000);
});

describe('what the process refuses', () => {
  it.concurrent('a target whose content is not what the engine says it wrote', async () => {
    const dir = project();
    const s = session(dir);
    expect((await warmRun(dir, s, SOURCE)).warm).toBe(true);
    expect(await warmRun(dir, s, 'not what is on disk')).toEqual({ warmFailed: 'target-changed' });
  }, 120_000);

  it.concurrent('a project no file belongs to, when files were asked for', async () => {
    const dir = project();
    const s = session(dir);
    expect(await run(base(dir, { warm: { session: s }, projects: { 'test/a.test.mjs': ['nobody'] } }))).toEqual({ warmFailed: 'no-specifications' });
  }, 120_000);

  it.concurrent('a fault in a file the configuration imports is a rule, not a failure: refused as gated, and the process stays', async () => {
    // The adapter keeps a config file by name fresh, and a configuration's files once the process has told it; a file the config imports is first known to the process.
    const shared = "export const include = ['test/**/*.test.mjs'];\n";
    const dir = project({ 'shared.mjs': shared, 'vitest.config.mjs': "import { defineConfig } from 'vitest/config';\nimport { include } from './shared.mjs';\nexport default defineConfig({ test: { include } });\n" });
    const s = session(dir);
    // The adapter knows the configuration's files only after the process has started; the first request reaches the process itself.
    const refused = await run(base(dir, { warm: { session: s, target: { file: 'shared.mjs', sha256: sha(shared) } } }));
    expect(refused).toEqual({ warmFailed: 'config-target', warmGated: true });
    expect(s.configFiles.map((f) => f.split('/').pop())).toContain('shared.mjs');
    expect(s.alive).toBe(true);
  }, 120_000);

  it.concurrent('a file that changed under the run, that no transform saw again', async () => {
    const mutating = `${TEST}import { existsSync, writeFileSync } from 'node:fs';\nimport { test as t } from 'vitest';\nt('writes', () => { if (existsSync(new URL('../.mutate', import.meta.url))) writeFileSync(new URL('../src/f.mjs', import.meta.url), \`${SOURCE}// changed under the run\n\`); });\n`;
    const dir = project({ 'test/a.test.mjs': mutating });
    const s = session(dir);
    expect((await warmRun(dir, s, SOURCE)).warm).toBe(true); // loads src/f.mjs; the next run transforms nothing again
    writeFileSync(join(dir, '.mutate'), '');
    expect(await warmRun(dir, s, SOURCE)).toEqual({ warmFailed: 'disturbed' });
    expect(s.alive).toBe(false);
  }, 120_000);

  it.concurrent('a configuration that changed since the process loaded it', async () => {
    const dir = project({ 'vitest.config.mjs': "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { include: ['test/**/*.test.mjs'] } });\n" });
    const s = session(dir);
    expect((await warmRun(dir, s, SOURCE)).warm).toBe(true);
    expect(s.configFiles.map((f) => f.split('/').pop())).toContain('vitest.config.mjs');
    writeFileSync(join(dir, 'vitest.config.mjs'), "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { include: ['test/**/*.test.mjs'], testTimeout: 1 } });\n");
    expect(await warmRun(dir, s, SOURCE)).toEqual({ warmFailed: 'config-changed' });
    expect(s.alive).toBe(false);
  }, 120_000);
});

describe('the process', () => {
  it.concurrent('writes the sidecar of every run, so the kind of each failure is read on a warm run too', async () => {
    const dir = project();
    const s = session(dir);
    const A = SOURCE.replace('x + 1', 'x + 9');
    edit(dir, A);
    const first = await warmRun(dir, s, A, { bail: true });
    expect(first.run).toMatchObject({ outcome: 'fail', assertionFailures: 1, exceptionFailures: 0, bailed: true });
    const second = await warmRun(dir, s, A, { bail: true });
    expect(second.run).toMatchObject({ outcome: 'fail', assertionFailures: 1, exceptionFailures: 0, bailed: true });
    edit(dir, SOURCE.replace('return x + 1;', 'throw new Error("boom");'));
    const thrown = await warmRun(dir, s, readFileSync(join(dir, 'src/f.mjs'), 'utf8'));
    expect(thrown.run.exceptionFailures).toBeGreaterThan(0);
    expect(thrown.run.assertionFailures).toBe(0);
  }, 120_000);

  it.concurrent('keeps what a vite plugin keeps: a leak a fresh first run is there to expose', async () => {
    // The plugin counts the transforms of src/f.mjs. A fresh process transforms it once (1). A warm process transforms it again after it was invalidated (2).
    const dir = project({ 'vitest.config.mjs': "import { defineConfig } from 'vitest/config';\nlet n = 0;\nexport default defineConfig({ plugins: [{ name: 'count', enforce: 'post', transform(code, id) { return id.endsWith('src/f.mjs') ? code.replace('__N__', String(++n)) : null; } }], test: { include: ['test/**/*.test.mjs'] } });\n", 'test/a.test.mjs': "import { test, expect } from 'vitest';\nimport { n } from '../src/f.mjs';\ntest('first transform', () => { expect(n).toBe(1); });\n" });
    const code = (text) => `export const n = __N__;\n// ${text}\n`;
    edit(dir, code('one'));
    const s = session(dir);
    const first = await warmRun(dir, s, code('one'));
    expect(first.run.outcome).toBe('pass');
    edit(dir, code('two'));
    const second = await warmRun(dir, s, code('two'));
    const fresh = await freshRun(dir);
    expect(fresh.run.outcome).toBe('pass');
    expect(second.run.outcome).toBe('fail'); // the leak is real: warm and fresh disagree
  }, 120_000);
});
