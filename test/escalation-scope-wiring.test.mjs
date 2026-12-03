// @req FR-10
// #261: `--whole-suite-escalation` reaches the probe from every command that
// applies faults, is off without it and is refused elsewhere; and the scope is
// part of the reuse key. The probe itself is replaced, so nothing runs.
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { FIXTURE_GIT } from './helpers/git.mjs';

const seen = [];
vi.mock('../src/probe/probe.mjs', async (actual) => ({
  ...(await actual()),
  probe: vi.fn(async (opts) => { seen.push(opts); throw new Error('testguard-test: probe not run'); }),
}));
const { main } = await import('../src/cli.mjs');
const { carryRefusal, reusableRun, sameEscalationScope } = await import('../src/probe/probe.mjs');

const capture = () => ({ out: () => {}, err: () => {} });
let dir;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'tg-scope-wiring-'));
  mkdirSync(join(dir, 'src'));
  mkdirSync(join(dir, 'test'));
  writeFileSync(join(dir, 'package.json'), '{"name":"w","private":true,"type":"module"}\n');
  writeFileSync(join(dir, 'src', 'f.mjs'), 'export const f = (x) => x + 1;\n');
  writeFileSync(join(dir, 'test', 'f.test.mjs'), "import { test } from 'vitest';\ntest('f', () => {});\n");
  const producedBy = { producer: 'agent', by: 'test' };
  writeFileSync(join(dir, 'testguard.claims.json'), JSON.stringify({ schemaVersion: 1, claims: [{
    id: 'W-001', statement: 'f adds.', source: { kind: 'spec', ref: 'README.md' }, severity: 'high', producedBy, defendedBy: ['test/f.test.mjs'],
    faults: [{ id: 'F1', description: 'd', faultClass: 'other', file: 'src/f.mjs', find: 'x + 1', replace: 'x + 2', producedBy }],
  }] }));
  const git = (...args) => spawnSync('git', [...FIXTURE_GIT, '-c', 'user.email=f@example.invalid', '-c', 'user.name=f', ...args], { cwd: dir, encoding: 'utf8' });
  git('init', '-q'); git('add', '-A'); git('commit', '-q', '-m', 'w');
  writeFileSync(join(dir, 'src', 'g.mjs'), 'export function g(x) {\n  if (x > 1) return x + 1;\n  return x;\n}\n');
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const optionsFor = async (argv) => {
  seen.length = 0;
  await main(argv, capture());
  expect(seen.length).toBeGreaterThan(0);
  return seen[0];
};

describe('--whole-suite-escalation reaches the probe', () => {
  it('probe: off by default, on with the flag', async () => {
    expect((await optionsFor(['probe', dir, '--quiet'])).wholeSuiteEscalation).toBeFalsy();
    expect((await optionsFor(['probe', dir, '--quiet', '--whole-suite-escalation'])).wholeSuiteEscalation).toBe(true);
  });
  it('admit: the same', async () => {
    const test = join(dir, 'test', 'f.test.mjs');
    expect((await optionsFor(['admit', test, '--claim', 'W-001'])).wholeSuiteEscalation).toBeFalsy();
    expect((await optionsFor(['admit', test, '--claim', 'W-001', '--whole-suite-escalation'])).wholeSuiteEscalation).toBe(true);
  });
  it('sweep: the same', async () => {
    expect((await optionsFor(['sweep', dir, '--changed', 'HEAD', '--include-dirty', '--quiet'])).wholeSuiteEscalation).toBeFalsy();
    expect((await optionsFor(['sweep', dir, '--changed', 'HEAD', '--include-dirty', '--quiet', '--whole-suite-escalation'])).wholeSuiteEscalation).toBe(true);
  });
  it('another command refuses it with a usage error', async () => {
    const errors = [];
    const code = await main(['status', dir, '--whole-suite-escalation'], { out: () => {}, err: (m) => errors.push(m) });
    expect(code).toBe(3);
    expect(errors.join('')).toContain('--whole-suite-escalation is only valid on');
  });
});

describe('the escalation scope is part of the reuse key', () => {
  const runner = { name: 'vitest', version: '5.1.2', source: 'project' };
  const instrument = { toolVersion: '1', digest: 'd' };
  const previous = (extra = {}) => ({ tool: { version: '1' }, run: { confirmRuns: 3, runner, instrument, workers: 1, serial: true, ...extra } });
  const policy = (extra = {}) => ({ confirmRuns: 3, workers: 1, serial: true, runner, instrument, ...extra });

  it('a scoped record is reused by a scoped run, a whole-suite record by a whole-suite run, and neither by the other', () => {
    expect(sameEscalationScope({}, false)).toBe(true);
    expect(sameEscalationScope({ escalationScope: 'whole-suite' }, true)).toBe(true);
    expect(sameEscalationScope({}, true)).toBe(false);
    expect(sameEscalationScope({ escalationScope: 'whole-suite' }, false)).toBe(false);
    expect(reusableRun(previous(), policy())).toBe(true);
    expect(reusableRun(previous({ escalationScope: 'whole-suite' }), policy({ wholeSuite: true }))).toBe(true);
    expect(reusableRun(previous(), policy({ wholeSuite: true }))).toBe(false);
    expect(reusableRun(previous({ escalationScope: 'whole-suite' }), policy())).toBe(false);
  });
  it('says why in words', () => {
    expect(carryRefusal(previous(), policy({ wholeSuite: true }))).toContain('--whole-suite-escalation');
    expect(carryRefusal(previous({ escalationScope: 'whole-suite' }), policy())).toContain('ran the whole suite');
    expect(carryRefusal(previous(), policy())).toBeUndefined();
  });
});
