// #259, the engine half, with a spy runner that spawns no test process: it
// answers from the source text alone and records the `bail` option of every
// call. A faulted run asked to bail reports only the first failing test (a bare
// exception); a faulted run that runs every test also reports the later
// assertion; unmodified source passes. Shared by test/bail-engine-*.test.mjs,
// one file per claim so that each claim pays only for the probes it reads.
import { afterAll, beforeAll, expect } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { probe } from '../../src/probe/probe.mjs';
import { RUNNERS } from '../../src/probe/runners/index.mjs';
import * as nodeTest from '../../src/probe/runners/node-test.mjs';
import { markBailed } from '../../src/probe/runners/shared.mjs';
import { validate } from '../../spec/lib/validate.mjs';
import { FIXTURE_GIT } from './git.mjs';

const calls = [];
const result = (outcome, assertionFailures, exceptionFailures, failedTests) => ({
  run: { outcome, tests: { total: 2, passed: 2 - failedTests.length, failed: failedTests.length }, assertionFailures, exceptionFailures, durationMs: 1 },
  timeouts: 0, failedTests, provenance: {},
});
const spy = {
  ...nodeTest,
  async run(opts) {
    const source = readFileSync(join(opts.projectDir, 'src', 'f.mjs'), 'utf8');
    const faulted = source.includes('boom');
    calls.push({ faulted, bail: opts.bail === true });
    if (!faulted) return result('pass', 0, 0, []);
    if (opts.bail === true) return markBailed(result('fail', 0, 1, ['test/f.test.mjs::calls f']), true);
    return result('fail', 1, 1, ['test/f.test.mjs::calls f', 'test/f.test.mjs::f does not throw']);
  },
};

const producedBy = { producer: 'agent', by: 'test' };
const claims = { schemaVersion: 1, claims: [{
  id: 'E-001', statement: 'f adds.', source: { kind: 'spec', ref: 'README.md' }, severity: 'high', producedBy, defendedBy: ['test/f.test.mjs'],
  faults: [{ id: 'F1', description: 'throws', faultClass: 'other', file: 'src/f.mjs', find: '  return x + 1;', replace: "  throw new Error('boom');", producedBy }],
}] };

const SITUATIONS = {
  plain: {},
  policy: { requireAssertionKill: true },
  noBail: { bail: false },
  // Two fault workers: scratch trees, the fan-out path, the same policy.
  fanOut: { mode: undefined, faultWorkers: 2, faultWorkersSource: 'flag', requireAssertionKill: true },
};

/**
 * Registers the fixture project and returns `seenAs(situation)` and
 * `reuseOf(key, opts)`. Each probe runs on first use inside a test, never in a
 * hook (a hook failure leaves no failing test body, and a fault must fail a
 * test), and is shared by the tests that read it.
 */
export function bailEngine() {
  let dir;
  beforeAll(() => {
    RUNNERS['bail-spy'] = spy;
    dir = mkdtempSync(join(tmpdir(), 'tg-bail-engine-'));
    mkdirSync(join(dir, 'src'));
    mkdirSync(join(dir, 'test'));
    writeFileSync(join(dir, 'package.json'), '{"name":"e","private":true,"type":"module"}\n');
    writeFileSync(join(dir, 'src', 'f.mjs'), 'export function f(x) {\n  return x + 1;\n}\n');
    writeFileSync(join(dir, 'test', 'f.test.mjs'), "import test from 'node:test';\nimport { f } from '../src/f.mjs';\ntest('calls f', () => { f(1); });\n");
    writeFileSync(join(dir, '.gitignore'), '.testguard\n');
    const git = (...args) => { const r = spawnSync('git', [...FIXTURE_GIT, '-c', 'user.email=f@example.invalid', '-c', 'user.name=f', ...args], { cwd: dir, encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr); };
    git('init', '-q'); git('add', '-A'); git('commit', '-q', '-m', 'e');
  });
  afterAll(() => { delete RUNNERS['bail-spy']; rmSync(dir, { recursive: true, force: true }); });

  const run = async (opts) => {
    calls.length = 0;
    const evidence = await probe({ projectDir: dir, claims, runnerName: 'bail-spy', mode: 'in-place', confirmRuns: 2, budgetMs: 10_000, escalate: false, toolVersion: 'test', ...opts });
    return { evidence, record: evidence.records[0], calls: [...calls], errors: validate('evidence', evidence).errors };
  };
  const cache = {};
  const once = (key, opts) => (cache[key] ??= run(opts));
  const seenAs = async (key) => {
    const seen = await once(key, SITUATIONS[key]);
    expect(seen.errors).toEqual([]);
    return seen;
  };
  const reuseOf = async (key, opts) => {
    const first = await seenAs('plain');
    // The engine now measures such a kill again, so no run leaves a bailed
    // exception-only record. This is one written by hand, as an older run of a
    // runner that could not re-measure would have recorded it.
    const previous = structuredClone(first.evidence);
    for (const r of previous.records) {
      r.detail.killKind = 'exception-only';
      r.detail.probeRuns = r.detail.probeRuns.map((p) => ({ ...p, bailed: true }));
    }
    const seen = await once(key, { previous, ...opts });
    expect(seen.errors).toEqual([]);
    return seen;
  };
  return { seenAs, reuseOf };
}
