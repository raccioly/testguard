// @req FR-10
// #259, measured: one small vitest project probed twice, once with probe runs
// that stop at their first failing test (the default) and once with --no-bail.
// The verdict map, the kill kinds and the assertion-policy result must be
// equal. It is not a defender of any claim: the fast halves are in
// bail.test.mjs.
//
// The project: one source file with f, g and h, and two defender files.
//   test/a.test.mjs  'calls g' (calls g and asserts nothing), then 'adds' (asserts f, and that g does not throw)
//   test/b.test.mjs  'h' asserts h
// Faults:
//   THROW in g  -> a bailed run stops at 'calls g', a bare exception; the
//                  assertion in 'adds' is never reached. With
//                  --require-assertion-kill this kill is measured again without
//                  bail, and is then an assertion kill, as the full run says.
//   WRONG in f  -> an assertion kill both ways.
//   WRONG in h  -> b.test.mjs fails; a.test.mjs passes or never starts.
//   no-op in f  -> survived both ways.
import { describe, it, expect, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { probe } from '../src/probe/probe.mjs';
import { validate } from '../spec/lib/validate.mjs';
import { evaluateAssertionPolicy } from '../src/probe/assertion-policy.mjs';
import { FIXTURE_GIT } from './helpers/git.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const FILES = {
  'package.json': '{"name":"bail","private":true,"type":"module"}\n',
  'src/f.mjs': 'export function f(x) {\n  return x + 1;\n}\nexport function g(x) {\n  return x + 2;\n}\nexport function h(x) {\n  return x + 3;\n}\n',
  'test/a.test.mjs': "import { test, expect } from 'vitest';\nimport { f, g } from '../src/f.mjs';\ntest('calls g', () => { g(1); });\ntest('adds', () => { expect(f(1)).toBe(2); expect(() => g(1)).not.toThrow(); });\n",
  'test/b.test.mjs': "import { test, expect } from 'vitest';\nimport { h } from '../src/f.mjs';\ntest('h', () => { expect(h(1)).toBe(4); });\n",
  '.gitignore': 'node_modules\n.testguard\n',
};

const producedBy = { producer: 'agent', by: 'test' };
const fault = (id, find, replace) => ({ id, description: id, faultClass: 'other', file: 'src/f.mjs', find, replace, producedBy });
const CLAIMS = {
  schemaVersion: 1,
  claims: [{
    id: 'BAIL-F', statement: 'f, g and h add.', source: { kind: 'spec', ref: 'README.md' }, severity: 'high', producedBy,
    defendedBy: ['test/a.test.mjs', 'test/b.test.mjs'],
    faults: [
      fault('THROW-G', '  return x + 2;', "  throw new Error('boom');"),
      fault('WRONG-F', '  return x + 1;', '  return x + 9;'),
      fault('WRONG-H', '  return x + 3;', '  return x + 7;'),
      fault('NOOP-F', 'export function f(x) {', 'export function f(x) { void 0;'),
    ],
  }],
};

const git = (cwd, ...args) => {
  const r = spawnSync('git', [...FIXTURE_GIT, '-c', 'user.email=f@example.invalid', '-c', 'user.name=f', ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
};

const scratches = [];
afterAll(() => { for (const d of scratches) rmSync(d, { recursive: true, force: true }); });

function project() {
  const dir = mkdtempSync(join(tmpdir(), 'tg-bail-'));
  scratches.push(dir);
  for (const [p, content] of Object.entries(FILES)) { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), content); }
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir');
  git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'fixture');
  return dir;
}

const run = (bail) => probe({ projectDir: project(), claims: CLAIMS, confirmRuns: 1, mode: 'worktree', runnerName: 'vitest', escalate: false, budgetMs: 60_000, toolVersion: 'test', bail, requireAssertionKill: true });
const verdicts = (evidence) => Object.fromEntries(evidence.records.map((r) => [r.subject.id, [r.verdict, r.detail?.killKind ?? null]]));

describe('a probe that stops at the first failing test reaches the same verdicts as one that runs every test', () => {
  let bailed;
  let full;
  it('probes the project both ways', async () => {
    [bailed, full] = await Promise.all([run(true), run(false)]);
    expect(validate('evidence', bailed).errors).toEqual([]);
    expect(validate('evidence', full).errors).toEqual([]);
  }, 300_000);

  it('the verdict map and the kill kinds are equal', () => {
    expect(verdicts(bailed)).toEqual(verdicts(full));
    expect(verdicts(full)).toEqual({ 'THROW-G': ['killed', 'assertion'], 'WRONG-F': ['killed', 'assertion'], 'WRONG-H': ['killed', 'assertion'], 'NOOP-F': ['survived', null] });
  });

  it('the assertion-policy result is equal', () => {
    expect(evaluateAssertionPolicy(bailed.records)).toEqual(evaluateAssertionPolicy(full.records));
  });

  it('the run block records the choice; only the bailed run counts re-runs', () => {
    expect(bailed.run.bail).toBe(true);
    expect(full.run.bail).toBeUndefined();
    expect(full.run.measurements?.bailReruns).toBeUndefined();
    // THROW-G's bailed runs saw only the bare exception: measured once more, without bail.
    expect(bailed.run.measurements.bailReruns).toBe(1);
    const throwG = bailed.records.find((r) => r.subject.id === 'THROW-G');
    expect(throwG.detail.probeRuns.some((r) => r.bailed)).toBe(false);
    const wrongF = bailed.records.find((r) => r.subject.id === 'WRONG-F');
    expect(wrongF.detail.probeRuns.every((r) => r.bailed === true)).toBe(true);
    expect(full.records.every((r) => (r.detail?.probeRuns ?? []).every((p) => p.bailed === undefined))).toBe(true);
  });
});
