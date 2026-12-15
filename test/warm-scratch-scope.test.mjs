// A warm vitest process STARTS with the same private temp and data directory a
// fresh runner gets under --scratch-dir (scratch-dir.mjs childScope). vitest
// writes its API token under XDG_DATA_HOME while it starts, before any run
// applies its own environment, so the scope must be in the spawn environment:
// otherwise the warm default writes into the caller's home on Linux
// (test/write-boundary.acceptance.test.mjs).
import { afterAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWarmSession } from '../src/probe/runners/vitest-warm.mjs';
import { withScratchBase } from '../src/scratch-dir.mjs';

const SERVER = join(dirname(fileURLToPath(import.meta.url)), 'helpers', 'fake-warm-server.mjs');
const dirs = [];
const sessions = [];
afterAll(() => {
  for (const s of sessions) s.dispose();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const tempDir = (prefix) => { const d = realpathSync(mkdtempSync(join(tmpdir(), prefix))); dirs.push(d); return d; };

describe('a warm vitest process under --scratch-dir', () => {
  it('starts with XDG_DATA_HOME and TMPDIR under the scratch root, removed when the process ends', async () => {
    const scratch = tempDir('tg-warm-scratch-');
    const out = join(tempDir('tg-warm-out-'), 'env.json');
    const s = createWarmSession({ projectDir: process.cwd(), serverFile: SERVER, graceMs: 1500 });
    sessions.push(s);
    const r = await withScratchBase(scratch, () => s.run({ words: ['vitest', 'run'], budgetMs: 5000, request: { fake: 'env', out, outputFile: join(scratch, 'r.json') } }));
    expect(r.ok).toBe(true);
    const env = JSON.parse(readFileSync(out, 'utf8'));
    expect(String(env.XDG_DATA_HOME).startsWith(join(scratch, 'testguard-child-'))).toBe(true);
    expect(String(env.TMPDIR).startsWith(join(scratch, 'testguard-child-'))).toBe(true);
    s.dispose();
    const left = () => readdirSync(scratch).filter((name) => name.startsWith('testguard-child-'));
    const deadline = Date.now() + 10_000;
    while (left().length > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
    expect(left()).toEqual([]);
    expect(existsSync(scratch)).toBe(true);
  }, 30_000);
});
