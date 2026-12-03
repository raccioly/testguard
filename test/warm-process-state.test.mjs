// @req FR-10
// #260: what a warm process keeps between runs. A test that changes process-level
// state (a global, an environment variable, the working directory, a module's own
// singleton) must see a clean process on every warm run, as it does in a fresh one,
// for every pool vitest can be told to use. Each run's test asserts the state is
// untouched when it starts, so a worker that survived a run would fail it, and the
// outcome must equal the fresh process's. The other kind of state, the one the
// vitest process itself owns, is covered where it is refused or exposed: a global
// setup (test/warm-server-refusals.test.mjs) and a plugin's counter
// (test/warm-server.test.mjs).
import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { run } from '../src/probe/runners/vitest.mjs';
import { createWarmSession } from '../src/probe/runners/vitest-warm.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = (n) => `export const f = (x) => x + ${n};\nexport let calls = 0;\nexport const bump = () => ++calls;\n`;
const TEST = [
  "import { test, expect } from 'vitest';",
  "import { f, bump } from '../src/f.mjs';",
  "const cwd = process.cwd();",
  "test('state', () => {",
  "  expect(globalThis.__seen).toBeUndefined();",
  "  expect(process.env.TG_SEEN).toBeUndefined();",
  "  expect(bump()).toBe(1);",
  "  globalThis.__seen = 1; process.env.TG_SEEN = '1'; try { process.chdir('/'); } catch { /* not allowed in a worker thread */ }",
  "  expect(cwd.includes('tg-warm-state-')).toBe(true);",
  "  expect(f(1)).toBe(2);",
  "});",
  '',
].join('\n');
const POOLS = {
  'forks (default)': '',
  'forks, no isolation': "pool: 'forks', isolate: false",
  'one fork, no isolation': "pool: 'forks', poolOptions: { forks: { singleFork: true, isolate: false } }",
  'threads, no isolation': "pool: 'threads', isolate: false",
  'one thread, no isolation': "pool: 'threads', poolOptions: { threads: { singleThread: true, isolate: false } }",
  'vmThreads': "pool: 'vmThreads'",
  'one worker, files in series': 'maxWorkers: 1, fileParallelism: false, isolate: false',
};
const dirs = [];
const sessions = [];
afterAll(() => { for (const s of sessions) s.dispose(); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function project(pool) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-warm-state-'));
  dirs.push(dir);
  const files = {
    'package.json': '{"name":"w","private":true,"type":"module"}\n',
    'vitest.config.mjs': `import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { include: ['test/**/*.test.mjs']${pool ? `, ${pool}` : ''} } });\n`,
    'test/a.test.mjs': TEST,
    'src/f.mjs': source(1),
  };
  for (const [p, content] of Object.entries(files)) { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), content); }
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir');
  return dir;
}
const base = (dir) => ({ projectDir: dir, files: ['test/a.test.mjs'], budgetMs: 60_000, serial: true, workers: 1 });
const outcome = (r) => `${r.run.outcome}/${r.run.assertionFailures} assertion/${r.run.exceptionFailures} exception`;

describe('a warm run starts from a clean process, whichever pool runs the tests', () => {
  for (const [label, pool] of Object.entries(POOLS)) {
    it.concurrent(label, async () => {
      const dir = project(pool);
      const s = createWarmSession({ projectDir: dir });
      sessions.push(s);
      // Pass, fail (the fault), pass again, fail again: the state a run leaves must not reach the next.
      for (const [n, expected] of [[1, 'pass/0 assertion/0 exception'], [9, 'fail/1 assertion/0 exception'], [1, 'pass/0 assertion/0 exception'], [9, 'fail/1 assertion/0 exception']]) {
        const content = source(n);
        writeFileSync(join(dir, 'src/f.mjs'), content);
        const warm = await run({ ...base(dir), warm: { session: s, target: { file: 'src/f.mjs', sha256: createHash('sha256').update(content).digest('hex') } } });
        expect(warm.warm, `${label} run with ${n}`).toBe(true);
        expect(outcome(warm)).toBe(expected);
      }
      // A fresh process agrees with the last warm run.
      expect(outcome(await run(base(dir)))).toBe('fail/1 assertion/0 exception');
    }, 120_000);
  }
});
