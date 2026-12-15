import { fingerprint } from '../../lib/fingerprint.mjs';
import { sha256 } from '../../../src/util/hash.mjs';

const PRODUCED_BY = { producer: 'human', by: 'maintainer', at: '2026-09-17T02:00:00Z' };
const CLAIM_SOURCE = { kind: 'spec', ref: 'docs/spec.md#rule' };

export function makeClaim(overrides = {}) {
  const claim = {
    id: 'C-001',
    statement: 'The value never goes below zero.',
    source: { ...CLAIM_SOURCE },
    severity: 'high',
    producedBy: { ...PRODUCED_BY },
    defendedBy: ['test/a.test.mjs'],
    faults: [{
      id: 'F1',
      description: 'Clamping guard removed.',
      faultClass: 'guard-removed',
      file: 'src/a.mjs',
      find: 'if (x < 0) return 0;',
      replace: 'if (false) return 0;',
      producedBy: { ...PRODUCED_BY },
    }],
    ...overrides,
  };
  return claim;
}

export function makeClaims(overrides = {}) {
  return { schemaVersion: 1, claims: [makeClaim()], ...overrides };
}

export function makeRecord({ claimId = 'C-001', faultId = 'F1', file = 'src/a.mjs', verdict = 'killed', overrides = {} } = {}) {
  const runOk = { outcome: 'fail', tests: { total: 1, passed: 0, failed: 1 }, assertionFailures: 1, exceptionFailures: 0, durationMs: 12 };
  const basePass = { outcome: 'pass', tests: { total: 1, passed: 1, failed: 0 }, assertionFailures: 0, exceptionFailures: 0, durationMs: 10 };
  return {
    fingerprint: fingerprint({ claimId, subjectId: faultId, file, verdict }),
    claim: { id: claimId, statement: 'The value never goes below zero.', severity: 'high', source: { ...CLAIM_SOURCE }, producedBy: { ...PRODUCED_BY } },
    subject: {
      kind: 'fault',
      id: faultId,
      file,
      faultClass: 'guard-removed',
      description: 'Clamping guard removed.',
      contentHash: sha256('if (x < 0) return 0;=>if (false) return 0;'),
      producedBy: { ...PRODUCED_BY },
    },
    verdict,
    detail: {
      baselineRuns: [basePass, basePass, basePass],
      probeRuns: verdict === 'killed' ? [runOk, runOk, runOk] : verdict === 'survived' ? [basePass, basePass, basePass] : [],
      ...(verdict === 'killed' ? { killKind: 'assertion' } : {}),
    },
    defenders: {
      selectionSource: 'claim',
      requested: ['test/a.test.mjs'],
      resolved: ['test/a.test.mjs'],
      nocover: false,
    },
    inputs: {
      targetHash: sha256('target'),
      defenderHashes: { 'test/a.test.mjs': sha256('defender') },
      testUniverseHash: sha256('universe'),
      discoveryHashes: {},
    },
    ...overrides,
  };
}

export function makeEvidence(overrides = {}) {
  const records = overrides.records ?? [makeRecord()];
  return {
    schemaVersion: 1,
    tool: { name: 'testguard', version: '0.1.0' },
    run: {
      id: 'run-1',
      startedAt: '2026-09-17T02:00:00Z',
      repo: { head: 'a'.repeat(40), dirty: false },
      runner: { name: 'vitest', version: '5.1.2', source: 'project' },
      confirmRuns: 3,
      mode: 'worktree',
      ...(overrides.run ?? {}),
    },
    records,
    ...Object.fromEntries(Object.entries(overrides).filter(([k]) => k !== 'run' && k !== 'records')),
  };
}

export function makeBaseline(overrides = {}) {
  const fp = fingerprint({ claimId: 'C-001', subjectId: 'F1', file: 'src/a.mjs', verdict: 'survived' });
  return {
    schemaVersion: 1,
    tool: { name: 'testguard', version: '0.1.0' },
    createdAt: '2026-09-17T02:00:00Z',
    head: 'deadbeefcafe',
    fingerprints: { [fp]: 1 },
    dirty: false,
    ...overrides,
  };
}

export function makeBrief(overrides = {}) {
  return {
    schemaVersion: 1,
    tool: { name: 'testguard', version: '0.1.0' },
    generatedAt: '2026-09-17T02:00:00Z',
    head: 'deadbeefcafe',
    heading: '## TEST BLINDSPOT CONTEXT',
    summary: { claims: 1, byVerdict: { killed: 1 }, new: 0, baselined: 0 },
    items: [],
    text: '## TEST BLINDSPOT CONTEXT\n\nAll claims defended.\n',
    ...overrides,
  };
}

export function makeStatus(overrides = {}) {
  return {
    schemaVersion: 1,
    tool: { name: 'testguard', version: '0.1.0' },
    generatedAt: '2026-09-17T02:00:00Z',
    state: 'clean',
    provisional: false,
    counts: { claims: 1, faults: 1, byVerdict: { killed: 1 }, new: 0, baselined: 0 },
    next: { action: 'none', command: 'none', why: 'All claims defended.' },
    stale: [],
    invalidFaults: [],
    changedFaults: [],
    findings: [],
    ...overrides,
  };
}

export function makeGate(overrides = {}) {
  return {
    schemaVersion: 1,
    tool: { name: 'testguard', version: '0.4.0' },
    generatedAt: '2026-09-17T02:00:00Z',
    ref: 'origin/main',
    base: 'a'.repeat(40),
    head: 'b'.repeat(40),
    includeDirty: false,
    strict: false,
    changed: 1,
    evaluated: 1,
    excluded: [],
    covered: [{ file: 'src/a.mjs', by: 'fault', claimIds: ['C-001'] }],
    uncovered: [],
    reliedOn: [],
    expired: [],
    exitCode: 0,
    ...overrides,
  };
}

export function makeIgnore(overrides = {}) {
  return {
    schemaVersion: 1,
    entries: [
      { kind: 'path', pattern: 'src/legacy/**', reason: 'Scheduled for removal.', by: 'maintainer', at: '2026-09-17T02:00:00Z' },
    ],
    ...overrides,
  };
}

export function makeConfig(overrides = {}) {
  return { schemaVersion: 1, runner: 'vitest', workers: 1, confirm: 3, budget: 120000, ...overrides };
}

export function makeError(overrides = {}) {
  return {
    schemaVersion: 1,
    tool: { name: 'testguard', version: '0.1.0' },
    error: { kind: 'claims-file', message: 'missing claims file', exitCode: 2 },
    ...overrides,
  };
}
