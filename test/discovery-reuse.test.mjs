// @req NFR-03
// What lets one test listing stand for another (#283): the conditions of the proof, each caught by a case below.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createDiscoveryManifest, hashDiscoveryConfigs } from '../src/probe/runners/discovery.mjs';
import { collectOwnedManifests } from '../src/probe/universe.mjs';
import * as pythonRunner from '../src/probe/runners/python.mjs';
import { dirtyForbidsReuse, reusableListings, reuseFrom, parseStatusRecords, mayKeepWorkingListings } from '../src/probe/discovery-reuse.mjs';

// A stand-in owning runner, so collecting owned listings is counted without a browser or a process.
const owned = vi.hoisted(() => ({ listed: 0 }));
vi.mock('../src/probe/runners/playwright.mjs', async (importOriginal) => {
  const actual = await importOriginal();
  const { createDiscoveryManifest: make } = await import('../src/probe/runners/discovery.mjs');
  return {
    ...actual,
    check: async () => ({ ok: true, version: '1.0.0' }),
    discoverTests: async ({ version }) => { owned.listed += 1; return make({ runner: 'playwright', version, files: ['e2e/a.e2e.mjs'], configFiles: [] }); },
  };
});

// ---------------------------------------------------------------------------------------------------------------
// The proof, without a runner: each condition is one fault the unit tests below must catch.
// ---------------------------------------------------------------------------------------------------------------

const manifestOf = (dir, files, configRoots = []) => createDiscoveryManifest({ runner: 'vitest', version: '3.0.0', files, configFiles: hashDiscoveryConfigs(dir, configRoots) });
const rec = (status, path) => ({ status, path });
const forbids = (records, manifest, extra = {}) => dirtyForbidsReuse({
  records, entries: [{ manifest }], root: '/repo', projectDir: '/repo', read: () => 'export const x = 1;\n', committed: () => 'export const x = 1;\n', ...extra,
});

describe('which uncommitted paths forbid reusing a listing', () => {
  let dir;
  let manifest;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tg-reuse-unit-'));
    mkdirSync(join(dir, 'test')); mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'test/a.test.mjs'), 'x\n'); writeFileSync(join(dir, 'package.json'), '{}\n');
    manifest = manifestOf(dir, ['test/a.test.mjs']);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('lets an unrelated notes file or an unrelated modified source file through', () => {
    expect(forbids([rec('??', 'notes.txt'), rec(' M', 'src/b.mjs'), rec('M ', 'README.md')], manifest)).toBeNull();
  });

  it('refuses a path a listing names, and a configuration input', () => {
    expect(forbids([rec(' M', 'test/a.test.mjs')], manifest)).toMatch(/a listing names it/);
    expect(forbids([rec(' M', 'package.json')], manifest)).toMatch(/a listing depends on it/);
  });

  it('refuses an untracked, deleted, renamed, copied or staged-new file a runner could collect, whatever its name', () => {
    for (const status of ['??', ' D', 'D ', 'A ', 'R ', 'C ', 'AM']) {
      expect(forbids([rec(status, 'ignored/new.test.mjs')], manifest), status).toMatch(/added, removed or renamed/);
      expect(forbids([rec(status, 'lib/helper.ts')], manifest), status).toMatch(/added, removed or renamed/);
      expect(forbids([rec(status, 'Makefile')], manifest), `${status} with no extension`).toMatch(/added, removed or renamed/);
    }
    expect(forbids([rec('??', 'docs/notes.md')], manifest)).toBeNull();
  });

  it('reads an extension a listing already holds as collectable', () => {
    const odd = createDiscoveryManifest({ runner: 'vitest', version: '3.0.0', files: ['test/a.check.vue'], configFiles: [] });
    expect(forbids([rec('??', 'ui/b.vue')], odd)).toMatch(/added, removed or renamed/);
  });

  it('refuses an untracked directory and a merge conflict', () => {
    expect(forbids([rec('??', 'newdir/')], manifest)).toMatch(/untracked directory/);
    expect(forbids([rec('UU', 'src/b.mjs')], manifest)).toMatch(/merge conflict/);
  });

  it('refuses a modified file shaped like a test, or one that holds in-source tests in either version', () => {
    expect(forbids([rec(' M', 'e2e/empty.mjs')], manifest)).toMatch(/shaped like a test/);
    expect(forbids([rec(' M', 'src/b.mjs')], manifest, { read: () => 'if (import.meta.vitest) {}\n' })).toMatch(/in-source tests/);
    expect(forbids([rec(' M', 'src/b.mjs')], manifest, { committed: () => 'if (import.meta.vitest) {}\n' })).toMatch(/in-source tests/);
    expect(forbids([rec(' M', 'src/b.mjs')], manifest, { committed: () => null })).toMatch(/in-source tests/);
  });

  it('parses a rename into the new file and a deleted source', () => {
    expect(parseStatusRecords('R  new.txt\0old.mjs\0?? a.txt\0 M b.mjs\0')).toEqual([
      { status: 'R ', path: 'new.txt' }, { status: ' D', path: 'old.mjs' }, { status: '??', path: 'a.txt' }, { status: ' M', path: 'b.mjs' },
    ]);
    expect(forbids(parseStatusRecords('R  new.txt\0old.mjs\0'), manifest)).toMatch(/old\.mjs is added, removed or renamed/);
  });

  describe('the scratch tree', () => {
    const reusable = (scratch, records = []) => reusableListings({
      records, entries: new Map([['runner', { manifest }]]), root: scratch, projectDir: scratch, scratchDir: scratch,
      read: () => '', committed: () => '',
    });
    let scratch;
    beforeEach(() => {
      scratch = mkdtempSync(join(tmpdir(), 'tg-reuse-scratch-'));
      mkdirSync(join(scratch, 'test'));
      writeFileSync(join(scratch, 'test/a.test.mjs'), 'x\n'); writeFileSync(join(scratch, 'package.json'), '{}\n');
    });
    afterEach(() => rmSync(scratch, { recursive: true, force: true }));

    it('stands in when the configuration hashes to the recorded ones', () => {
      expect([...reusable(scratch).keys()]).toEqual(['runner']);
    });

    it('does not stand in when a configuration input hashes differently there', () => {
      writeFileSync(join(scratch, 'package.json'), '{"type":"module"}\n');
      expect(reusable(scratch).size).toBe(0);
    });

    it('does not stand in when a configuration file exists only there', () => {
      writeFileSync(join(scratch, 'vitest.config.mjs'), 'export default {};\n');
      expect(reusable(scratch).size).toBe(0);
    });

    it('does not stand in when a listed file is missing there (an ignored file)', () => {
      rmSync(join(scratch, 'test/a.test.mjs'));
      expect(reusable(scratch).size).toBe(0);
    });

    it('does not stand in when a dirty path forbids it, even if the hashes agree', () => {
      expect(reusable(scratch, [rec('??', 'x/new.test.mjs')]).size).toBe(0);
    });

    it('is asked for a manifest only for the runner, version and engine it was made for', () => {
      const ask = reuseFrom(reusable(scratch));
      const same = { name: 'vitest' };
      expect(ask({ name: 'runner' }, { version: '3.0.0' })).toBeUndefined(); // another name than the manifest's
      const entries = new Map([[same, { manifest }]]);
      const reuse = reuseFrom(entries);
      expect(reuse(same, { version: '3.0.0' })).toBe(manifest);
      expect(reuse(same, { version: '3.0.1' })).toBeUndefined();
      expect(reuse(same, { version: '3.0.0', engine: 'pytest' })).toBeUndefined();
      expect(reuse({ name: 'vitest' }, { version: '3.0.0' })).toBeUndefined(); // another runner object
    });
  });
});

describe('the guard on keeping working-tree listings', () => {
  it('keeps them only for the implicit HEAD without --ignore-dirty', () => {
    expect(mayKeepWorkingListings({ refExplicit: false, ignoreDirty: false })).toBe(true);
    expect(mayKeepWorkingListings({ refExplicit: true, ignoreDirty: false })).toBe(false);
    expect(mayKeepWorkingListings({ refExplicit: false, ignoreDirty: true })).toBe(false);
  });
});

describe('collecting owned listings with a reusable one', () => {
  const stand = createDiscoveryManifest({ runner: 'playwright', version: '1.0.0', files: ['e2e/a.e2e.mjs'], configFiles: [] });
  const collect = (reuse) => collectOwnedManifests(pythonRunner, undefined, { projectDir: '/nowhere', sourceDir: '/nowhere', reuse });
  beforeEach(() => { owned.listed = 0; });

  it('does not list an owning runner whose listing is supplied', async () => {
    const { manifests } = await collect(() => stand);
    expect(owned.listed).toBe(0);
    expect([...manifests.values()]).toEqual([stand]);
  });

  it('lists it when nothing is supplied', async () => {
    const { manifests } = await collect(() => undefined);
    expect(owned.listed).toBe(1);
    expect([...manifests.values()][0].files).toEqual(['e2e/a.e2e.mjs']);
    await collect(undefined);
    expect(owned.listed).toBe(2);
  });
});
