import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectOwnedManifests } from '../src/probe/universe.mjs';
import { OWNED_RUNNERS, RUNNERS } from '../src/probe/runners/index.mjs';
import { createImportResolver } from '../src/probe/imports.mjs';
import { anchorFor } from '../src/scaffold/scaffold.mjs';
import { win32TaskkillListed } from '../src/probe/runners/process-tree.mjs';

const dirs = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true });
});

describe('Item 14 smaller correctness guards', () => {
  it('collectOwnedManifests uses Promise.allSettled and reports the first error in fixed owned order', async () => {
    expect(OWNED_RUNNERS.length).toBeGreaterThanOrEqual(2);
    // First owned runner rejects AFTER the second owned runner:
    // Promise.all would race and throw the second; allSettled throws the first in owned order.
    vi.spyOn(OWNED_RUNNERS[0], 'check').mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 30));
      throw new Error('first-owned-error');
    });
    vi.spyOn(OWNED_RUNNERS[1], 'check').mockImplementation(async () => {
      throw new Error('second-owned-error');
    });
    await expect(
      collectOwnedManifests(RUNNERS.vitest, null, { projectDir: '.', sourceDir: '.' }),
    ).rejects.toThrow('first-owned-error');
  });

  it('createImportResolver keys parseCache by content hash so updated file contents never hit stale parses', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tg-impcache-'));
    dirs.push(dir);
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src', 'a.mjs'), "import './b.mjs';\nexport const a = 1;\n");
    writeFileSync(join(dir, 'src', 'b.mjs'), 'export const b = 1;\n');
    writeFileSync(join(dir, 'src', 'c.mjs'), 'export const c = 1;\n');

    const resolver = createImportResolver(dir);
    const first = resolver.closure([join(dir, 'src', 'a.mjs')]);
    expect(first.files).toEqual(['src/a.mjs', 'src/b.mjs']);

    writeFileSync(join(dir, 'src', 'b.mjs'), "import './c.mjs';\nexport const b = 2;\n");
    const second = resolver.closure([join(dir, 'src', 'a.mjs')]);
    expect(second.files).toEqual(['src/a.mjs', 'src/b.mjs', 'src/c.mjs']);
  });

  it('anchorFor counts non-overlapping occurrences just like locate() and mutate()', () => {
    expect(anchorFor('aaa', 'aa', 0)).toEqual({ hits: 1, occurrence: 1 });
    expect(anchorFor('aaaa', 'aa', 2)).toEqual({ hits: 2, occurrence: 2 });
  });

  it('win32TaskkillListed treats already-exited taskkill failures as listed when process is dead', () => {
    expect(win32TaskkillListed({ status: 0 })).toBe(true);
    expect(win32TaskkillListed({ status: 128, stderr: '' }, () => false)).toBe(true);
    expect(win32TaskkillListed({ status: 1, stderr: 'ERROR: The process "42" not found.' }, () => false)).toBe(true);
    expect(win32TaskkillListed({ status: 1, stderr: 'ERROR: not found' }, () => true)).toBe(false);
    expect(win32TaskkillListed({ status: 5, stderr: 'Access is denied' }, () => false)).toBe(false);
    expect(win32TaskkillListed({ status: null, error: new Error('spawn failed') }, () => false)).toBe(false);
  });
});
