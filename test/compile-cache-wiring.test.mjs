// @req FR-10
// #261, Part A, the wiring: a vitest run (fresh or warm) gets the command's
// compile cache in its environment, and the answer does not change with it.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { run } from '../src/probe/runners/vitest.mjs';
import { createWarmSession } from '../src/probe/runners/vitest-warm.mjs';
import { compileCacheSupported } from '../src/probe/runners/compile-cache.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const dirs = [];
const sessions = [];
// When this suite runs under TestGuard, its own vitest process already has a compile
// cache in the environment and the children below would inherit it. Take it out, so
// what a child has is what the runner gave it.
const inherited = { cache: process.env.NODE_COMPILE_CACHE, disable: process.env.NODE_DISABLE_COMPILE_CACHE };
beforeAll(() => { delete process.env.NODE_COMPILE_CACHE; delete process.env.NODE_DISABLE_COMPILE_CACHE; });
afterAll(() => {
  if (inherited.cache !== undefined) process.env.NODE_COMPILE_CACHE = inherited.cache;
  if (inherited.disable !== undefined) process.env.NODE_DISABLE_COMPILE_CACHE = inherited.disable;
  for (const s of sessions) s.dispose();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const SOURCE = 'export const f = (x) => x + 1;\n';
// The test fails unless the child was given a compile cache directory.
const TEST = "import { test, expect } from 'vitest';\nimport { existsSync } from 'node:fs';\nimport { f } from '../src/f.mjs';\ntest('cache', () => { expect(existsSync(process.env.NODE_COMPILE_CACHE ?? '/nonexistent')).toBe(true); expect(f(1)).toBe(2); });\n";

function project() {
  const dir = mkdtempSync(join(tmpdir(), 'tg-cc-wire-'));
  dirs.push(dir);
  const files = {
    'package.json': '{"name":"w","private":true,"type":"module"}\n',
    'vitest.config.mjs': "import { defineConfig } from 'vitest/config';\nexport default defineConfig({ test: { include: ['test/**/*.test.mjs'] } });\n",
    'test/a.test.mjs': TEST,
    'src/f.mjs': SOURCE,
  };
  for (const [p, content] of Object.entries(files)) { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), content); }
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir');
  return dir;
}
const base = (dir) => ({ projectDir: dir, files: ['test/a.test.mjs'], budgetMs: 60_000, serial: true, workers: 1 });

describe.skipIf(!compileCacheSupported())('a vitest child has the command\'s compile cache', () => {
  it('in a fresh process', async () => {
    const r = await run(base(project()));
    expect(r.run.outcome).toBe('pass');
  }, 120_000);

  it('in a warm process', async () => {
    const dir = project();
    const s = createWarmSession({ projectDir: dir });
    sessions.push(s);
    const r = await run({ ...base(dir), warm: { session: s, target: { file: 'src/f.mjs', sha256: createHash('sha256').update(SOURCE).digest('hex') } } });
    expect(r.warm).toBe(true);
    expect(r.run.outcome).toBe('pass');
  }, 120_000);
});
