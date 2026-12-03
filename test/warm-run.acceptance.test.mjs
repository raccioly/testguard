// @req FR-10
// #260, measured: one small vitest project probed twice, with and without
// --warm-runner. The verdict map and the kill kinds must be equal; under the
// flag a kill's probe runs are fresh, warm, warm. Four faults on ONE file in a
// fixed order is the case a warm process gets wrong when it only watches the
// modules it saw being transformed: the file is restored and faulted again.
// A second project reaches the same file through a symlink (`src/f.mjs` is a
// link to `lib/f.mjs`), the stale edit the corpus found. Not a defender of any
// claim: the fast halves are in test/warm-*.test.mjs.
import { describe, it, expect, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { probe } from '../src/probe/probe.mjs';
import { validate } from '../spec/lib/validate.mjs';
import { FIXTURE_GIT } from './helpers/git.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = 'export function f(x) {\n  return x + 1;\n}\nexport function g(x) {\n  return x + 2;\n}\nexport function h(x) {\n  return x + 3;\n}\n';
const TESTS = {
  'test/a.test.mjs': "import { test, expect } from 'vitest';\nimport { f, g } from '../src/f.mjs';\ntest('adds', () => { expect(f(1)).toBe(2); expect(g(1)).toBe(3); });\n",
  'test/b.test.mjs': "import { test, expect } from 'vitest';\nimport { h } from '../src/f.mjs';\ntest('h', () => { expect(h(1)).toBe(4); });\n",
};
const COMMON = { 'package.json': '{"name":"warm","private":true,"type":"module"}\n', '.gitignore': 'node_modules\n.testguard\n', ...TESTS };
const PLAIN = { ...COMMON, 'src/f.mjs': SOURCE };

const producedBy = { producer: 'agent', by: 'test' };
const fault = (id, find, replace) => ({ id, description: id, faultClass: 'other', file: 'src/f.mjs', find, replace, producedBy });
const CLAIMS = {
  schemaVersion: 1,
  claims: [{
    id: 'WARM-F', statement: 'f, g and h add.', source: { kind: 'spec', ref: 'README.md' }, severity: 'high', producedBy,
    defendedBy: ['test/a.test.mjs', 'test/b.test.mjs'],
    faults: [
      fault('WRONG-F', '  return x + 1;', '  return x + 9;'),
      fault('WRONG-G', '  return x + 2;', '  return x + 8;'),
      fault('WRONG-H', '  return x + 3;', '  return x + 7;'),
      fault('NOOP-F', 'export function f(x) {', 'export function f(x) { void 0;'),
      fault('WRONG-F-AGAIN', '  return x + 1;', '  return x * 5;'),
    ],
  }],
};

const git = (cwd, ...args) => {
  const r = spawnSync('git', [...FIXTURE_GIT, '-c', 'user.email=f@example.invalid', '-c', 'user.name=f', ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
};
const scratches = [];
afterAll(() => { for (const d of scratches) rmSync(d, { recursive: true, force: true }); });

function project(files, { linked = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-warm-'));
  scratches.push(dir);
  for (const [p, content] of Object.entries(files)) { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), content); }
  if (linked) { mkdirSync(join(dir, 'lib')); writeFileSync(join(dir, 'lib/f.mjs'), SOURCE); mkdirSync(join(dir, 'src')); symlinkSync('../lib/f.mjs', join(dir, 'src/f.mjs')); }
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir');
  git(dir, 'init', '-q'); git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'fixture');
  return dir;
}

const run = (dir, warmRunner, extra = {}) => probe({ projectDir: dir, claims: CLAIMS, confirmRuns: 3, mode: 'worktree', runnerName: 'vitest', escalate: false, budgetMs: 60_000, toolVersion: 'test', bail: false, warmRunner, ...extra });
const verdicts = (evidence) => Object.fromEntries(evidence.records.map((r) => [r.subject.id, [r.verdict, r.detail?.killKind ?? null, r.detail?.probeRuns?.map((p) => p.tests.failed)]]));
const pattern = (record, key) => record.detail[key].map((r) => r.process);

describe('a probe served by a warm vitest reaches the verdicts a fresh-process probe reaches', () => {
  for (const [label, files, linked] of [['a project', PLAIN, false], ['a project whose source is a symlink', COMMON, true]]) {
    describe(label, () => {
      let warm;
      let cold;
      it('probes the project both ways', async () => {
        [warm, cold] = await Promise.all([run(project(files, { linked }), true), run(project(files, { linked }), false)]);
        expect(validate('evidence', warm).errors).toEqual([]);
        expect(validate('evidence', cold).errors).toEqual([]);
      }, 300_000);

      it('the verdict map, the kill kinds and the failed-test counts are equal, and equal to what the faults do', () => {
        expect(verdicts(warm)).toEqual(verdicts(cold));
        expect(Object.fromEntries(Object.entries(verdicts(cold)).map(([id, [v]]) => [id, v]))).toEqual({ 'WRONG-F': 'killed', 'WRONG-G': 'killed', 'WRONG-H': 'killed', 'NOOP-F': 'survived', 'WRONG-F-AGAIN': 'killed' });
      });

      it('a kill rests on a fresh first run and a survivor is measured with fresh processes', () => {
        const byId = Object.fromEntries(warm.records.map((r) => [r.subject.id, r]));
        for (const id of ['WRONG-F', 'WRONG-G', 'WRONG-H', 'WRONG-F-AGAIN']) expect(pattern(byId[id], 'probeRuns')).toEqual(['fresh', 'warm', 'warm']);
        expect(pattern(byId['NOOP-F'], 'probeRuns')).toEqual(['fresh', 'fresh', 'fresh']);
        expect(pattern(byId['WRONG-F'], 'baselineRuns')).toEqual(['fresh', 'warm', 'warm']);
        expect(warm.run.warmRunner).toBe(true);
        expect(warm.run.measurements.warmFallbacks).toBe(0);
      });

      it('a run without the flag records nothing about it', () => {
        expect(cold.run.warmRunner).toBeUndefined();
        expect(cold.run.measurements.warmFallbacks).toBeUndefined();
        expect(JSON.stringify(cold)).not.toContain('"process"');
      });
    });
  }
});
