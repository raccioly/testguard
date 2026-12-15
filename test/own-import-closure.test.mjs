import { describe, expect, it } from 'vitest';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createImportResolver } from '../src/probe/imports.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// A computed import()/require() anywhere in the engine makes the import
// closure of every claim that reaches it indeterminate, so a change to any
// file (a Homebrew formula, a doc) selects all of those claims and a scoped
// self-probe re-measures about half the claims file. 0.27.0's typecheck worker
// once did this with `import(pathToFileURL(tsEntry).href)`.
describe('the engine import closure stays followable', () => {
  it('no module reachable from the CLI loads a computed specifier', () => {
    const result = createImportResolver(ROOT).closure([join(ROOT, 'src', 'cli.mjs')]);
    const computed = (result.issues ?? []).filter((issue) => issue.code === 'computed-specifier' && issue.file.startsWith('src/'));
    expect(computed).toEqual([]);
    expect(result.files).toContain('src/probe/typecheck-worker.mjs');
  });
});
