// @req NFR-03
// How many test listings a probe makes with something uncommitted (#283). The proof itself is in discovery-reuse.test.mjs.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

// Counted, not replaced: each call is a real listing, the slowest step of a pre-flight on a large repository.
const listings = vi.hoisted(() => ({ vitest: [], playwright: [] }));
vi.mock('../src/probe/runners/vitest.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, discoverTests: (options) => { listings.vitest.push(options.projectDir); return actual.discoverTests(options); } };
});
// A stand-in owning runner, resolvable when the project holds `pw.marker`, so the owned listing can be counted without a browser.
vi.mock('../src/probe/runners/playwright.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  const { existsSync } = await import('node:fs');
  const { join: joinPath } = await import('node:path');
  const { createDiscoveryManifest, hashDiscoveryConfigs } = await import('../src/probe/runners/discovery.mjs');
  return {
    ...actual,
    check: async ({ projectDir }) => (existsSync(joinPath(projectDir, 'pw.marker')) ? { ok: true, version: '1.0.0' } : actual.check({ projectDir })),
    discoverTests: async ({ projectDir, version }) => {
      listings.playwright.push(projectDir);
      return createDiscoveryManifest({ runner: 'playwright', version, files: ['e2e/a.e2e.mjs'], configFiles: hashDiscoveryConfigs(projectDir, []) });
    },
  };
});

const { probe } = await import('../src/probe/probe.mjs');
const { PreconditionError } = await import('../src/probe/worktree.mjs');
const { FIXTURE_GIT } = await import('./helpers/git.mjs');
const { scaledTimeout } = await import('./helpers/scaled-timeout.mjs');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const git = (dir, ...args) => execFileSync('git', [...FIXTURE_GIT, '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...args], { cwd: dir, encoding: 'utf8', timeout: 10000 });

// ---------------------------------------------------------------------------------------------------------------
// The probe: how many listings a command makes.
// ---------------------------------------------------------------------------------------------------------------

/** One module and its test, a vitest config that leaves `ignored/` out, and a stand-in owning runner with one test of its own. */
function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'tg-reuse-'));
  for (const sub of ['src', 'test', 'e2e', 'ignored']) mkdirSync(join(dir, sub));
  writeFileSync(join(dir, 'src/a.mjs'), 'export const a = () => 1;\n');
  writeFileSync(join(dir, 'src/other.mjs'), 'export const other = 1;\n');
  writeFileSync(join(dir, 'test/a.test.mjs'), "import { test, expect } from 'vitest';\nimport { a } from '../src/a.mjs';\ntest('a', () => expect(a()).toBe(1));\n");
  writeFileSync(join(dir, 'test/b.test.mjs'), "import { test, expect } from 'vitest';\ntest('b', () => expect(1).toBe(1));\n");
  writeFileSync(join(dir, 'e2e/a.e2e.mjs'), 'export {};\n');
  writeFileSync(join(dir, 'pw.marker'), 'x\n');
  writeFileSync(join(dir, 'vitest.config.mjs'), "export default { test: { exclude: ['ignored/**', 'node_modules/**'] } };\n");
  writeFileSync(join(dir, '.gitignore'), 'node_modules\nlocal/\nvite.config.mjs\n');
  writeFileSync(join(dir, 'notes.txt'), 'notes\n');
  git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'one');
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir');
  const claims = { schemaVersion: 1, claims: [{ id: 'C-1', statement: 's', source: { kind: 'manual' }, severity: 'low', producedBy: { producer: 'human' }, defendedBy: ['test/a.test.mjs'],
    faults: [{ id: 'F1', description: 'd', faultClass: 'literal-changed', file: 'src/a.mjs', find: '=> 1', replace: '=> 2', producedBy: { producer: 'human' } }] }] };
  return { dir, claims };
}

const run = (r, extra = {}) => probe({ projectDir: r.dir, claims: r.claims, mode: 'worktree', confirmRuns: 1, budgetMs: 60_000, escalate: false, toolVersion: 't', onWarn: () => {}, ...extra });
const counts = () => ({ vitest: listings.vitest.length, playwright: listings.playwright.length });

describe('one listing for the dirty-tree check and the scratch tree (#283)', () => {
  let r;
  beforeEach(() => { listings.vitest.length = 0; listings.playwright.length = 0; });
  afterEach(() => { if (r) rmSync(r.dir, { recursive: true, force: true }); r = undefined; });
  const T = () => scaledTimeout(90_000);

  it('lists once, in the scratch tree, when nothing is uncommitted', async () => {
    r = repo();
    const evidence = await run(r);
    expect(evidence.records.map((x) => x.verdict)).toEqual(['killed']);
    expect(counts()).toEqual({ vitest: 1, playwright: 1 });
  }, T());

  it.each([
    ['an untracked notes file', (dir) => writeFileSync(join(dir, 'scratch.txt'), 'x\n')],
    ['an edited notes file', (dir) => writeFileSync(join(dir, 'notes.txt'), 'edited\n')],
    ['an edited source file no test names', (dir) => writeFileSync(join(dir, 'src/other.mjs'), 'export const other = 2;\n')],
  ])('lists once, not twice, with %s uncommitted', async (_name, dirty) => {
    r = repo();
    dirty(r.dir);
    const evidence = await run(r);
    expect(evidence.records.map((x) => x.verdict)).toEqual(['killed']);
    expect(counts()).toEqual({ vitest: 1, playwright: 1 });
    expect(listings.vitest[0]).toBe(r.dir); // the listing that stood for both was made in the user's tree
  }, T());

  it('gives the same universe whether the listing was reused or made again', async () => {
    r = repo();
    const clean = await run(r);
    const reused = (writeFileSync(join(r.dir, 'notes.txt'), 'edited\n'), await run(r));
    expect(clean.records[0].inputs.testUniverseHash).toMatch(/^[0-9a-f]{64}$/);
    expect(reused.records[0].inputs).toEqual(clean.records[0].inputs);
    expect(reused.records[0].verdict).toBe(clean.records[0].verdict);
  }, T());

  it.each([
    ['a deleted test file', (dir) => rmSync(join(dir, 'test/b.test.mjs'))],
    ['a test file renamed to a name no runner collects', (dir) => { git(dir, 'mv', 'test/b.test.mjs', 'test/b.test.txt'); }],
    ['an untracked test file in a place the user tree leaves out', (dir) => writeFileSync(join(dir, 'ignored/c.test.mjs'), 'export {};\n')],
  ])('lists again in the scratch tree with %s', async (_name, dirty) => {
    r = repo();
    dirty(r.dir);
    const evidence = await run(r);
    expect(evidence.records).toHaveLength(1);
    expect(counts().vitest).toBe(2);
    expect(listings.vitest[1]).not.toBe(r.dir);
  }, T());

  it('lists again when the configuration hashes differently in the scratch tree (an ignored config file only the user tree has)', async () => {
    r = repo();
    writeFileSync(join(r.dir, 'vite.config.mjs'), 'export default {};\n'); // ignored by git: HEAD has no such file
    writeFileSync(join(r.dir, 'notes.txt'), 'edited\n');
    const evidence = await run(r);
    expect(evidence.records).toHaveLength(1);
    expect(counts().vitest).toBe(2);
  }, T());

  it('lists again when the listing names a file that git ignores while something else is uncommitted', async () => {
    r = repo();
    mkdirSync(join(r.dir, 'local'));
    writeFileSync(join(r.dir, 'local/c.test.mjs'), "import { test } from 'vitest';\ntest('c', () => {});\n");
    writeFileSync(join(r.dir, 'notes.txt'), 'edited\n');
    const evidence = await run(r);
    expect(evidence.records).toHaveLength(1);
    expect(counts().vitest).toBe(2); // the ignored test is in the user tree's listing and absent from HEAD's
  }, T());

  it('refuses, after one listing, a dirty test the listing names', async () => {
    r = repo();
    writeFileSync(join(r.dir, 'test/b.test.mjs'), "import { test, expect } from 'vitest';\ntest('b', () => expect(2).toBe(2));\n");
    await expect(run(r)).rejects.toThrow(PreconditionError);
    expect(counts().vitest).toBe(1);
  }, T());

  it('keeps its old counts under --ignore-dirty, an explicit --ref, --include-dirty and --in-place', async () => {
    r = repo();
    writeFileSync(join(r.dir, 'notes.txt'), 'edited\n');
    await run(r, { ignoreDirty: true });
    expect(counts().vitest).toBe(2);
    listings.vitest.length = 0;
    await run(r, { ref: 'HEAD', refExplicit: true });
    expect(counts().vitest).toBe(2);
    listings.vitest.length = 0;
    await run(r, { includeDirty: true });
    expect(counts().vitest).toBe(1); // the snapshot is its own tree and nothing was listed before it
    listings.vitest.length = 0;
    await run(r, { mode: 'in-place' });
    expect(counts().vitest).toBe(1);
  }, scaledTimeout(240_000));
});
