// @req FR-10
// #259: the Python runner stops a probe run at its first FAILED test through
// its own plugin (pytest) and runner (unittest), on TESTGUARD_BAIL. An
// unexpected success is reported as failed by both engines but never stops
// the run: pytest's --maxfail and unittest's failfast do not stop there either.
// The full runner path, both engines, real interpreter; the fast halves are
// in runner-python-bail.test.mjs. No network, no package manager.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pinned, resetInterpreterCache } from '../src/probe/runners/python.mjs';

const dirs = [];
afterEach(() => { resetInterpreterCache(); while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true }); });

/** Two failing tests after an expected failure and an unexpected success: neither of those stops a bailed run, the first real failure does. */
function project() {
  const dir = mkdtempSync(join(tmpdir(), 'tg-pybail-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'tests'));
  writeFileSync(join(dir, 'tests', '__init__.py'), '');
  writeFileSync(join(dir, 'tests', 'test_a.py'), [
    'import unittest',
    'class A(unittest.TestCase):',
    '    @unittest.expectedFailure',
    '    def test_0_xfail(self):',
    '        self.assertEqual(1, 2)',
    '    @unittest.expectedFailure',
    '    def test_1_xpass(self):',
    '        pass',
    '    def test_2_fails(self):',
    '        self.assertEqual(1, 2)',
    '    def test_3_fails(self):',
    '        raise ValueError("x")',
    '',
  ].join('\n'));
  return dir;
}

const hasPytest = spawnSync('python3', ['-c', 'import pytest'], { encoding: 'utf8' }).status === 0;

describe.each([['unittest', true], ['pytest', hasPytest]])('%s stops at the first failed test only on a bailed run', (engine, available) => {
  it.skipIf(!available)('bailed: one real failure; the xfail and the xpass before it do not stop the run', async () => {
    const dir = project();
    const r = await pinned(engine).run({ projectDir: dir, files: ['tests/test_a.py'], budgetMs: 30_000, bail: true });
    expect(r.run.bailed).toBe(true);
    expect(r.run.outcome).toBe('fail');
    expect(r.failedTests.filter((t) => /test_[23]/.test(t))).toHaveLength(1);
    expect(r.failedTests.some((t) => /test_1_xpass/.test(t))).toBe(true);
  }, 40_000);

  it.skipIf(!available)('full: every failure, and no bailed mark', async () => {
    const dir = project();
    const r = await pinned(engine).run({ projectDir: dir, files: ['tests/test_a.py'], budgetMs: 30_000 });
    expect(r.run.bailed).toBeUndefined();
    expect(r.failedTests.filter((t) => /test_[23]/.test(t))).toHaveLength(2);
  }, 40_000);
});
