// @req FR-10
// #261, Part A: the vitest children of one command share a V8 compile cache.
// What must hold: it is the command's own directory under the scratch root,
// it is removed when the command ends, a caller's own setting wins, and many
// processes writing and reading it at once always see their own source.
import { afterAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { compileCacheEnv, compileCacheSupported } from '../src/probe/runners/compile-cache.mjs';
import { withScratchBase } from '../src/scratch-dir.mjs';

const dirs = [];
const tmp = (name) => { const d = mkdtempSync(join(tmpdir(), name)); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const supported = compileCacheSupported();

describe('the compile cache environment', () => {
  it.skipIf(!supported)('is one directory per scratch root, under it, the same for every child of the command', () => {
    const base = tmp('tg-cc-base-');
    const other = tmp('tg-cc-other-');
    const a = withScratchBase(base, () => compileCacheEnv({}));
    const b = withScratchBase(base, () => compileCacheEnv({}));
    const c = withScratchBase(other, () => compileCacheEnv({}));
    expect(a.NODE_COMPILE_CACHE.startsWith(join(base, 'testguard-compile-cache-'))).toBe(true);
    expect(b).toEqual(a);
    expect(c.NODE_COMPILE_CACHE.startsWith(other)).toBe(true);
    expect(c.NODE_COMPILE_CACHE).not.toBe(a.NODE_COMPILE_CACHE);
    expect(existsSync(a.NODE_COMPILE_CACHE)).toBe(true);
  });

  it('keeps what the caller set', () => {
    expect(compileCacheEnv({ NODE_COMPILE_CACHE: '/somewhere' })).toEqual({});
    expect(compileCacheEnv({ NODE_DISABLE_COMPILE_CACHE: '1' })).toEqual({});
  });

  it.skipIf(!supported)('is removed when the command ends', () => {
    const base = tmp('tg-cc-exit-');
    const script = join(base, 'run.mjs');
    writeFileSync(script, `import { compileCacheEnv } from ${JSON.stringify(pathToFileURL(join(process.cwd(), 'src/probe/runners/compile-cache.mjs')).href)};\nconsole.log(compileCacheEnv({}).NODE_COMPILE_CACHE);\n`);
    const r = spawnSync(process.execPath, [script], { encoding: 'utf8', env: { ...process.env, TESTGUARD_SCRATCH_DIR: base } });
    expect(r.status).toBe(0);
    const dir = r.stdout.trim();
    // The command's directory is under the scratch root it named, and gone when it ended.
    expect(dir.startsWith(tmpdir()) || dir.startsWith(base)).toBe(true);
    expect(existsSync(dir)).toBe(false);
  });
});

describe.skipIf(!supported)('processes that share one cache directory', () => {
  it('each get their own source back, whatever the others write and read at the same time', async () => {
    const root = tmp('tg-cc-stress-');
    const cache = join(root, 'cache');
    mkdirSync(cache);
    const MODULES = 24;
    const mod = (i, variant) => `export const value = ${i * 7 + variant};\nexport const text = ${JSON.stringify('m'.repeat(200 + i))};\n`;
    const write = (variant) => {
      const dir = join(root, `v${variant}`);
      mkdirSync(dir, { recursive: true });
      for (let i = 0; i < MODULES; i++) writeFileSync(join(dir, `m${i}.mjs`), mod(i, variant));
      writeFileSync(join(dir, 'main.mjs'), `${Array.from({ length: MODULES }, (_, i) => `import { value as v${i} } from './m${i}.mjs';`).join('\n')}\nconsole.log([${Array.from({ length: MODULES }, (_, i) => `v${i}`).join(',')}].reduce((a, b) => a + b, 0));\n`);
      return { dir, expected: Array.from({ length: MODULES }, (_, i) => i * 7 + variant).reduce((a, b) => a + b, 0) };
    };
    const variants = [write(0), write(1), write(2)];
    const once = (v) => new Promise((resolve) => {
      const child = spawn(process.execPath, [join(v.dir, 'main.mjs')], { env: { ...process.env, NODE_COMPILE_CACHE: cache }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = ''; let err = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (err += d));
      child.on('close', (code) => resolve({ code, out: out.trim(), err, expected: String(v.expected) }));
    });
    for (let round = 0; round < 4; round++) {
      const results = await Promise.all(Array.from({ length: 24 }, (_, i) => once(variants[i % variants.length])));
      for (const r of results) { expect(r.code, r.err).toBe(0); expect(r.out).toBe(r.expected); }
    }
  }, 120_000);
});
