// @req FR-10
// #259: the Python runner stops a probe run at its first FAILED test through
// its own plugin (pytest) and runner (unittest), on TESTGUARD_BAIL. An
// unexpected success is reported as failed by both engines but never stops
// the run: pytest's --maxfail and unittest's failfast do not stop there either.
// The plugin and the runner are driven directly with python3, one short
// process each; the full runner path, both engines, is in
// runner-python-bail.acceptance.test.mjs. No network, no package manager.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PYTHON_DIR } from '../src/probe/runners/python.mjs';

const dirs = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true }); });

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

/**
 * The pytest plugin's stop, driven without pytest: the plugin module imports
 * without it, and the stop is one attribute on the session. Prints whether the
 * session was told to stop after an unexpected success, then after a failure.
 */
function pluginStops(bail) {
  const script = [
    'import os, sys',
    `sys.path.insert(0, ${JSON.stringify(PYTHON_DIR)})`,
    'import _testguard_pytest_plugin as p',
    'class S: shouldfail = False',
    'class R:',
    '    def __init__(self, nodeid, longrepr): self.nodeid, self.longrepr, self.when = nodeid, longrepr, "call"',
    '    failed, skipped, passed = True, False, False',
    's = S()',
    'p.pytest_sessionstart(s)',
    'p.pytest_runtest_logreport(R("t.py::a", "Unexpected success"))',
    'after_xpass = bool(s.shouldfail)',
    'p.pytest_runtest_logreport(R("t.py::b", "AssertionError: no"))',
    'print(after_xpass, bool(s.shouldfail))',
  ].join('\n');
  const env = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' };
  if (bail) env.TESTGUARD_BAIL = '1'; else delete env.TESTGUARD_BAIL;
  const r = spawnSync('python3', ['-c', script], { encoding: 'utf8', env });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
}

describe('the pytest plugin stops the session at the first failed test, never at an unexpected success', () => {
  it('only on a bailed run', () => {
    expect(pluginStops(true)).toBe('False True');
    expect(pluginStops(false)).toBe('False False');
  }, 20_000);
});


/** The TestGuard unittest runner on the project above: the outcome of each test that ran. */
function unittestRun(bail) {
  const dir = project();
  const out = join(dir, 'report.json');
  const env = { ...process.env, PYTHONPATH: PYTHON_DIR, PYTHONDONTWRITEBYTECODE: '1', TESTGUARD_REPORT: out };
  if (bail) env.TESTGUARD_BAIL = '1'; else delete env.TESTGUARD_BAIL;
  const r = spawnSync('python3', [join(PYTHON_DIR, '_testguard_unittest_main.py'), 'tests/test_a.py'], { cwd: dir, encoding: 'utf8', env });
  if (r.status === null) throw new Error(r.stderr);
  return JSON.parse(readFileSync(out, 'utf8')).tests.map((t) => [String(t.id ?? t.name), t.outcome]);
}

describe('the unittest runner stops at the first failed test, never at an expected failure or an unexpected success', () => {
  const real = (tests) => tests.filter(([id, outcome]) => /test_[23]/.test(id) && outcome === 'failed').length;
  it('bailed: one real failure', () => expect(real(unittestRun(true))).toBe(1), 20_000);
  it('not bailed: every failure', () => expect(real(unittestRun(false))).toBe(2), 20_000);
});
