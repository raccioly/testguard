// @req FR-10
// #260: what the long-lived vitest refuses to serve (the other half of test/warm-server.test.mjs, split so no claim's defender is slow).
// Real vitest in small projects.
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

describe('what the process refuses', () => {
  it.concurrent('a target whose content is not what the engine says it wrote, and a project no file belongs to', async () => {
    const dir = project();
    const s = session(dir);
    expect((await warmRun(dir, s, SOURCE)).warm).toBe(true);
    expect(await warmRun(dir, s, 'not what is on disk')).toEqual({ warmFailed: 'target-changed' });
    expect(await run(base(dir, { warm: { session: s }, projects: { 'test/a.test.mjs': ['nobody'] } }))).toEqual({ warmFailed: 'no-specifications' });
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

  it.concurrent('a fault in a file the configuration imports is a rule, not a failure (refused as gated, the process stays); a configuration that changed since the process loaded it is refused and ends it', async () => {
    // The adapter keeps a config file by name fresh, and a configuration's files once the process has told it; a file the config imports is first known to the process.
    const shared = "export const include = ['test/**/*.test.mjs'];\n";
    const config = "import { defineConfig } from 'vitest/config';\nimport { include } from './shared.mjs';\nexport default defineConfig({ test: { include } });\n";
    const dir = project({ 'shared.mjs': shared, 'vitest.config.mjs': config });
    const s = session(dir);
    // The adapter knows the configuration's files only after the process has started; the first request reaches the process itself.
    const refused = await run(base(dir, { warm: { session: s, target: { file: 'shared.mjs', sha256: sha(shared) } } }));
    expect(refused).toEqual({ warmFailed: 'config-target', warmGated: true });
    expect(s.configFiles.map((f) => f.split('/').pop())).toEqual(expect.arrayContaining(['shared.mjs', 'vitest.config.mjs']));
    expect(s.alive).toBe(true);
    expect((await warmRun(dir, s, SOURCE)).warm).toBe(true);
    writeFileSync(join(dir, 'vitest.config.mjs'), config.replace('{ include }', '{ include, testTimeout: 1 }'));
    expect(await warmRun(dir, s, SOURCE)).toEqual({ warmFailed: 'config-changed' });
    expect(s.alive).toBe(false);
  }, 120_000);

  it.concurrent('a project with a global setup is a rule, not a failure: its state would outlive the run, so every run is fresh', async () => {
    // The setup makes a directory the test writes into and removes it at the end of the first run; a later run in the same process would find it gone.
    const setup = "import { mkdtempSync, rmSync } from 'node:fs';\nimport { tmpdir } from 'node:os';\nimport { join } from 'node:path';\nexport function setup() {\n  const dir = mkdtempSync(join(tmpdir(), 'gs-'));\n  process.env.TMPDIR = dir;\n  return () => rmSync(dir, { recursive: true, force: true });\n}\n";
    const config = "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { globalSetup: ['./setup.mjs'], include: ['test/**/*.test.mjs'] } });\n";
    const dir = project({ 'setup.mjs': setup, 'vitest.config.mjs': config });
    const s = session(dir);
    expect(await warmRun(dir, s, SOURCE)).toEqual({ warmFailed: 'global-setup', warmGated: true });
    expect(s.alive).toBe(true); // a rule: the process stays, and refuses each run in a line
    expect(shape(await freshRun(dir)).outcome).toBe('pass');
  }, 120_000);
});
