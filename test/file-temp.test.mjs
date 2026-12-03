// @req FR-10
// Every test file runs in its own temp directory inside the run's (#311, test/helpers/run-temp.mjs enterFileTemp), so the
// status advice, `clean` and the orphan sweep, which read every entry under the temp directory, never see another file's
// leftovers. Third file-class fix of the same cause (advice, probe-fast-path-cli, mcp): the cause is fixed once, here.
import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { scanOrphans } from '../src/clean/orphans.mjs';
import { FILE_PREFIX, createRunDir, enterFileTemp } from './helpers/run-temp.mjs';

const ROOT = join(import.meta.dirname, '..');
const roots = [];
afterEach(() => { while (roots.length) rmSync(roots.pop(), { recursive: true, force: true }); });
const scratchDir = (prefix) => { const d = realpathSync(mkdtempSync(join(tmpdir(), prefix))); roots.push(d); return d; };
/** An entry the orphan scan reports: a scratch tree of this tool with no owner record and older than 24 hours. */
const leaveOrphan = (base) => {
  const entry = join(base, 'testguard-AAAAAA');
  mkdirSync(entry);
  const old = new Date(Date.now() - 48 * 3600 * 1000);
  utimesSync(entry, old, old);
  return entry;
};

describe('a test file\'s own temp directory', () => {
  it('is made inside the run directory, named for the file, and exported as TMPDIR, TMP and TEMP; outside a run nothing changes', () => {
    const run = createRunDir(scratchDir('tg-file-temp-'));
    roots.push(run);
    const envA = { TESTGUARD_TEST_RUN_DIR: run };
    const envB = { TESTGUARD_TEST_RUN_DIR: run };
    const a = enterFileTemp(envA);
    const b = enterFileTemp(envB);
    expect(dirname(a)).toBe(run);
    expect(dirname(b)).toBe(run);
    expect(a).not.toBe(b);
    expect(a.slice(run.length + 1).startsWith(FILE_PREFIX)).toBe(true);
    expect([envA.TMPDIR, envA.TMP, envA.TEMP]).toEqual([a, a, a]);
    const bare = {};
    expect(enterFileTemp(bare)).toBeUndefined();
    expect(bare).toEqual({});
    expect(enterFileTemp({ TESTGUARD_TEST_RUN_DIR: join(run, 'gone') })).toBeUndefined();
  });

  it('keeps one file\'s scratch orphan out of another file\'s scan', () => {
    const run = createRunDir(scratchDir('tg-file-temp-'));
    roots.push(run);
    const a = enterFileTemp({ TESTGUARD_TEST_RUN_DIR: run });
    const b = enterFileTemp({ TESTGUARD_TEST_RUN_DIR: run });
    leaveOrphan(a);
    expect(scanOrphans(a).orphans).toHaveLength(1);
    expect(scanOrphans(b).orphans).toEqual([]);
  });

  it('is what this file runs in: tmpdir() is its own f-… directory inside the run\'s', () => {
    expect(dirname(tmpdir())).toBe(process.env.TESTGUARD_TEST_RUN_DIR);
    expect(tmpdir().slice(process.env.TESTGUARD_TEST_RUN_DIR.length + 1).startsWith(FILE_PREFIX)).toBe(true);
  });

  it('holds in a real run: two files at the same time, one leaves a scratch orphan, the other\'s scan finds none', () => {
    const project = scratchDir('tg-file-temp-run-');
    const sync = scratchDir('tg-file-temp-sync-');
    const shared = `
import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanOrphans } from ${JSON.stringify(join(ROOT, 'src', 'clean', 'orphans.mjs'))};
export const SYNC = ${JSON.stringify(sync)};
export const until = async (file) => { for (let i = 0; i < 400 && !existsSync(file); i++) await new Promise((r) => setTimeout(r, 50)); };
export const leave = () => { const e = join(tmpdir(), 'testguard-AAAAAA'); mkdirSync(e); const old = new Date(Date.now() - 48 * 3600 * 1000); utimesSync(e, old, old); };
export const found = () => scanOrphans(tmpdir()).orphans.length;
export const mark = (name, text = '1') => writeFileSync(join(SYNC, name), text);
`;
    writeFileSync(join(project, 'shared.mjs'), shared);
    writeFileSync(join(project, 'a.test.mjs'), `import { expect, it } from 'vitest';
import { SYNC, found, leave, mark, until } from './shared.mjs';
import { join } from 'node:path';
it('leaves an orphan and waits for the other file to look', async () => {
  leave();
  mark('left');
  await until(join(SYNC, 'looked'));
  expect(found()).toBe(1);
});
`);
    writeFileSync(join(project, 'b.test.mjs'), `import { expect, it } from 'vitest';
import { SYNC, found, mark, until } from './shared.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
it('looks only after the other file left its orphan, and finds none', async () => {
  await until(join(SYNC, 'left'));
  const count = found();
  mark('looked', String(count));
  expect(count).toBe(0);
});
`);
    writeFileSync(join(project, 'vitest.config.mjs'), `export default { test: { maxWorkers: 2, globalSetup: [${JSON.stringify(join(ROOT, 'test', 'helpers', 'run-temp.mjs'))}], setupFiles: [${JSON.stringify(join(ROOT, 'test', 'helpers', 'file-temp.mjs'))}] } };\n`);
    const r = spawnSync(process.execPath, [join(ROOT, 'node_modules', 'vitest', 'vitest.mjs'), 'run', '--root', project], { encoding: 'utf8', timeout: 120_000, cwd: project });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(existsSync(join(sync, 'looked'))).toBe(true);
    expect(readFileSync(join(sync, 'looked'), 'utf8')).toBe('0');
  }, 150_000);

  it('survives the leftovers of its own tests: an orphan left in this file\'s directory is found here and nowhere else', () => {
    const entry = leaveOrphan(tmpdir());
    expect(scanOrphans(tmpdir()).orphans.map((o) => o.path)).toEqual([entry]);
    rmSync(entry, { recursive: true, force: true });
  });
});
