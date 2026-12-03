// #260, the engine half, with a spy runner that spawns no test process. It
// stands in for vitest (name `vitest`, resolved from the project, a version the
// test names) and answers from the source text alone:
//   'boom' in src/f.mjs             the declared test fails (a kill)
//   'subtle' and the whole suite    other.test.mjs fails (an undeclared killer)
//   anything else                   everything passes
// It records every call with what the engine allowed it: the `warm` option
// (`{ session, target }`) and the budget. `script.warm(call)` may answer a warm
// request with a refusal (`{ warmFailed, warmGated? }`), and `script.delayMs`
// holds a faulted run long enough for two trees to overlap.
import { afterAll, beforeAll } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { probe } from '../../src/probe/probe.mjs';
import { RUNNERS } from '../../src/probe/runners/index.mjs';
import * as nodeTest from '../../src/probe/runners/node-test.mjs';
import { markBailed } from '../../src/probe/runners/shared.mjs';
import { createDiscoveryManifest } from '../../src/probe/runners/discovery.mjs';
import { validate } from '../../spec/lib/validate.mjs';
import { FIXTURE_GIT } from './git.mjs';

const producedBy = { producer: 'agent', by: 'test' };
const fault = (id, replace) => ({ id, description: id, faultClass: 'other', file: 'src/f.mjs', find: '  return x + 1;', replace, producedBy });
export const FAULTS = {
  KILL: fault('KILL', "  throw new Error('boom');"),
  SURVIVE: fault('SURVIVE', '  return x + 1; // noop'),
  SUBTLE: fault('SUBTLE', '  return x + 1; /* subtle */'),
};
export const claimsOf = (ids, extra = {}) => ({ schemaVersion: 1, claims: ids.map((id) => ({
  id: `W-${id}`, statement: 'f adds.', source: { kind: 'spec', ref: 'README.md' }, severity: 'high', producedBy, defendedBy: ['test/f.test.mjs'], ...extra, faults: [FAULTS[id]],
})) });

const result = (outcome, failedTests) => ({
  run: { outcome, tests: { total: 2, passed: 2 - failedTests.length, failed: failedTests.length }, assertionFailures: failedTests.length, exceptionFailures: 0, durationMs: 1 },
  timeouts: 0, failedTests, provenance: {},
});

/**
 * `version` is what the spy's check reports as the vitest version. Returns
 * `{ run(opts), calls, sessions }`; `calls` is reset by every `run`.
 */
let instances = 0;
export function warmEngine({ version = '5.1.2', source = 'project', script = {} } = {}) {
  const key = `warm-spy-${++instances}`;
  const calls = [];
  const sessions = new Set();
  let dir;
  const spy = {
    ...nodeTest,
    name: 'vitest',
    tests: (projectDir) => ['test/f.test.mjs', 'test/other.test.mjs'].filter((f) => existsSync(join(projectDir, f))),
    check: async () => ({ ok: true, version, source }),
    // The universe is the node:test listing, re-labelled as this runner's own.
    async discoverTests(options) {
      const m = await nodeTest.discoverTests(options);
      return createDiscoveryManifest({ runner: 'vitest', version, files: m.files, configFiles: m.configFiles, source: m.source, projects: m.projects });
    },
    async run(opts) {
      const text = readFileSync(join(opts.projectDir, 'src', 'f.mjs'), 'utf8');
      const call = { control: text.includes('negative control'), faulted: text.includes('boom'), subtle: text.includes('subtle'), all: opts.files.some((f) => f.includes('other')), bail: opts.bail === true, warm: opts.warm ?? null, budgetMs: opts.budgetMs, dir: opts.projectDir, commandTemplate: opts.commandTemplate };
      calls.push(call);
      if (opts.warm?.session) sessions.add(opts.warm.session);
      if (call.faulted || call.subtle || call.control) await new Promise((done) => setTimeout(done, script.delayMs ?? 0));
      if (opts.warm) {
        const refusal = script.warm?.(call, calls);
        if (refusal) return refusal;
      }
      const base = call.faulted || call.control ? result('fail', ['test/f.test.mjs::calls f']) : call.subtle && call.all ? result('fail', ['test/other.test.mjs::other']) : result('pass', []);
      const done = call.faulted && call.bail ? markBailed(base, true) : base;
      return opts.warm ? { ...done, warm: true } : done;
    },
  };

  beforeAll(() => {
    RUNNERS[key] = spy;
    dir = mkdtempSync(join(tmpdir(), 'tg-warm-engine-'));
    mkdirSync(join(dir, 'src'));
    mkdirSync(join(dir, 'test'));
    writeFileSync(join(dir, 'package.json'), '{"name":"e","private":true,"type":"module"}\n');
    writeFileSync(join(dir, 'src', 'f.mjs'), 'export function f(x) {\n  return x + 1;\n}\n');
    writeFileSync(join(dir, 'test', 'f.test.mjs'), "import test from 'node:test';\nimport { f } from '../src/f.mjs';\ntest('calls f', () => { f(1); });\n");
    writeFileSync(join(dir, 'test', 'other.test.mjs'), "import test from 'node:test';\nimport { f } from '../src/f.mjs';\ntest('other', () => { f(1); });\n");
    writeFileSync(join(dir, '.gitignore'), '.testguard\n');
    const git = (...args) => { const r = spawnSync('git', [...FIXTURE_GIT, '-c', 'user.email=f@example.invalid', '-c', 'user.name=f', ...args], { cwd: dir, encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr); };
    git('init', '-q'); git('add', '-A'); git('commit', '-q', '-m', 'e');
  });
  afterAll(() => { delete RUNNERS[key]; rmSync(dir, { recursive: true, force: true }); });

  const run = async (claims, opts = {}) => {
    calls.length = 0;
    const warnings = [];
    const evidence = await probe({ projectDir: dir, claims, runnerName: key, mode: 'in-place', confirmRuns: 3, budgetMs: 10_000, escalate: false, bail: false, toolVersion: 'test', onWarn: (m) => warnings.push(m), ...opts });
    return { evidence, records: evidence.records, calls: [...calls], warnings, errors: validate('evidence', evidence).errors, sessions: [...sessions] };
  };
  return { run, calls, sessions };
}

/** The processes that served each run of a record's list. */
export const processes = (record, key) => record.detail[key].map((run) => run.process);
