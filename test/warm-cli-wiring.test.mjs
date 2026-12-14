// @req FR-10
// #260: `--warm-runner` reaches the probe from every command that applies
// faults, is off without it, and is refused on any other command. The probe
// itself is replaced, so nothing runs: this checks the options handed to it.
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

const capture = () => ({ out: () => {}, err: () => {} });
let dir;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'tg-warm-wiring-'));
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
  // An unclaimed source file in the dirty tree: something for sweep to propose and probe.
  writeFileSync(join(dir, 'src', 'g.mjs'), 'export function g(x) {\n  if (x > 1) return x + 1;\n  return x;\n}\n');
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const optionsFor = async (argv) => {
  seen.length = 0;
  await main(argv, capture());
  expect(seen.length).toBeGreaterThan(0);
  return seen[0];
};

describe('--warm-runner and --no-warm-runner reach the probe', () => {
  it('probe: auto by default, true with --warm-runner, false with --no-warm-runner', async () => {
    expect((await optionsFor(['probe', dir, '--quiet'])).warmRunner).toBe('auto');
    expect((await optionsFor(['probe', dir, '--quiet', '--warm-runner'])).warmRunner).toBe(true);
    expect((await optionsFor(['probe', dir, '--quiet', '--no-warm-runner'])).warmRunner).toBe(false);
  });

  it('admit: the same', async () => {
    const test = join(dir, 'test', 'f.test.mjs');
    expect((await optionsFor(['admit', test, '--claim', 'W-001'])).warmRunner).toBe('auto');
    expect((await optionsFor(['admit', test, '--claim', 'W-001', '--warm-runner'])).warmRunner).toBe(true);
    expect((await optionsFor(['admit', test, '--claim', 'W-001', '--no-warm-runner'])).warmRunner).toBe(false);
  });

  it('sweep: the same', async () => {
    expect((await optionsFor(['sweep', dir, '--changed', 'HEAD', '--include-dirty', '--quiet'])).warmRunner).toBe('auto');
    expect((await optionsFor(['sweep', dir, '--changed', 'HEAD', '--include-dirty', '--quiet', '--warm-runner'])).warmRunner).toBe(true);
    expect((await optionsFor(['sweep', dir, '--changed', 'HEAD', '--include-dirty', '--quiet', '--no-warm-runner'])).warmRunner).toBe(false);
  });

  it('another command refuses it with a usage error', async () => {
    const errors = [];
    const code = await main(['status', dir, '--warm-runner'], { out: () => {}, err: (m) => errors.push(m) });
    expect(code).toBe(3);
    expect(errors.join('')).toContain('--warm-runner is only valid on');
    const offErrors = [];
    const offCode = await main(['status', dir, '--no-warm-runner'], { out: () => {}, err: (m) => offErrors.push(m) });
    expect(offCode).toBe(3);
    expect(offErrors.join('')).toContain('--no-warm-runner is only valid on');
  });
});
