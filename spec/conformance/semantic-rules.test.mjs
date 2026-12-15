import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validate, KINDS } from '../lib/validate.mjs';
import { fingerprint } from '../lib/fingerprint.mjs';
import {
  makeClaims, makeEvidence, makeRecord, makeBaseline,
  makeBrief, makeStatus, makeGate, makeIgnore, makeConfig, makeError,
} from './helpers/builders.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = join(HERE, 'examples');

const passRun = { outcome: 'pass', tests: { total: 1, passed: 1, failed: 0 }, assertionFailures: 0, exceptionFailures: 0, durationMs: 10 };
const failRun = { outcome: 'fail', tests: { total: 1, passed: 0, failed: 1 }, assertionFailures: 1, exceptionFailures: 0, durationMs: 12 };
const excRun = { outcome: 'fail', tests: { total: 1, passed: 0, failed: 1 }, assertionFailures: 0, exceptionFailures: 1, durationMs: 12 };

function reSign(record) {
  record.fingerprint = fingerprint({
    claimId: record.claim.id,
    subjectId: record.subject.id,
    file: record.subject.file ?? '',
    verdict: record.verdict,
  });
  return record;
}

describe('restored positive examples validate without errors', () => {
  const files = readdirSync(EXAMPLES_DIR).filter((f) => f.endsWith('.json')).sort();
  for (const file of files) {
    const kind = KINDS.find((k) => file === `${k}.json` || file.startsWith(`${k}-`));
    if (!kind) continue;
    it(`examples/${file} conforms as ${kind}`, () => {
      const doc = JSON.parse(readFileSync(join(EXAMPLES_DIR, file), 'utf8'));
      expect(validate(kind, doc).errors, file).toEqual([]);
    });
  }

  it('claims-methods.json carries scan and assertion methods alongside fault-injection', () => {
    const doc = JSON.parse(readFileSync(join(EXAMPLES_DIR, 'claims-methods.json'), 'utf8'));
    const subjects = doc.claims.flatMap((c) => c.faults);
    const methods = new Set(subjects.map((f) => f.method).filter(Boolean));
    expect(methods.has('scan')).toBe(true);
    expect(methods.has('assertion')).toBe(true);
  });
});

describe('builder-based negative conformance coverage (all restored rules)', () => {
  const cases = [
    // ── evidence (29 rules) ──
    ['evidence.killed-on-red-baseline', 'evidence', () => {
      const d = makeEvidence();
      d.records[0].detail.baselineRuns = [{ outcome: 'fail', tests: { total: 1, passed: 0, failed: 1 }, assertionFailures: 1, exceptionFailures: 0, durationMs: 10 }, passRun, passRun];
      return d;
    }, '/records/0/detail/baselineRuns'],
    ['evidence.negative-control-reached-on-a-kill', 'evidence', () => {
      const d = makeEvidence();
      d.records[0].detail.negativeControl = 'reached';
      return d;
    }, '/records/0/detail/negativeControl'],
    ['evidence.negative-control-not-reached-but-survived', 'evidence', () => {
      const d = makeEvidence({ records: [makeRecord({ verdict: 'survived' })] });
      d.records[0].detail.negativeControl = 'not-reached';
      return d;
    }, '/records/0/detail/negativeControl'],
    ['evidence.killkind-on-a-survivor', 'evidence', () => {
      const d = makeEvidence({ records: [makeRecord({ verdict: 'survived' })] });
      d.records[0].detail.killKind = 'assertion';
      return d;
    }, '/records/0/detail/killKind'],
    ['evidence.ignored-dirty-on-snapshot', 'evidence', () => {
      const d = makeEvidence({ run: { repo: { head: 'a'.repeat(40), dirty: true, snapshot: 'c'.repeat(40), ignoredDirty: ['src/a.mjs'] } } });
      return d;
    }, '/run/repo/ignoredDirty'],
    ['evidence.restore-skipped-in-place', 'evidence', () => {
      const d = makeEvidence({ run: { mode: 'in-place' }, records: [makeRecord({ verdict: 'unverifiable' })] });
      d.records[0].detail.reason = 'target-missing';
      d.records[0].detail.restoreSkipped = true;
      return d;
    }, '/records/0/detail/restoreSkipped'],
    ['evidence.escalation-skipped-and-escalated', 'evidence', () => {
      const d = makeEvidence({ records: [makeRecord({ verdict: 'survived' })] });
      d.records[0].detail.escalated = true;
      d.records[0].detail.escalationSkipped = 'not-requested';
      return d;
    }, '/records/0/detail/escalationSkipped'],
    ['evidence.escalation-skipped-on-a-kill', 'evidence', () => {
      const d = makeEvidence();
      d.records[0].detail.escalationSkipped = 'not-requested';
      return d;
    }, '/records/0/detail/escalationSkipped'],
    ['evidence.write-boundary-install-changed-recorded', 'evidence', () => makeEvidence({
      run: { writeBoundary: { installUnchanged: false, scratchDir: 'default' } },
    }), '/run/writeBoundary/installUnchanged'],
    ['evidence.write-boundary-scratch-dir-is-a-path', 'evidence', () => makeEvidence({
      run: { writeBoundary: { installUnchanged: true, scratchDir: '/tmp/scratch' } },
    }), '/run/writeBoundary/scratchDir'],
    ['evidence.fault-workers-runner-fan-out', 'evidence', () => makeEvidence({
      run: { faultWorkers: 2, faultWorkersSource: 'runner' },
    }), '/run/faultWorkers'],
    ['evidence.single-run-without-provisional', 'evidence', () => {
      const rec = makeRecord();
      rec.detail.baselineRuns = [passRun];
      rec.detail.probeRuns = [failRun];
      return makeEvidence({ run: { confirmRuns: 1 }, records: [rec] });
    }, '/run/provisional'],
    ['evidence.provisional-flag-on-confirmed-run', 'evidence', () => makeEvidence({
      run: { confirmRuns: 3, provisional: true },
    }), '/run/provisional'],
    ['evidence.target-not-imported-but-killed', 'evidence', () => {
      const d = makeEvidence();
      d.records[0].detail.targetNotImported = true;
      return d;
    }, '/records/0/detail/targetNotImported'],
    ['evidence.probe-error-without-message', 'evidence', () => {
      const d = makeEvidence({ records: [makeRecord({ verdict: 'unverifiable' })] });
      d.records[0].detail.reason = 'probe-error';
      return d;
    }, '/records/0/detail/message'],
    ['evidence.unverifiable-without-reason', 'evidence', () => makeEvidence({
      records: [makeRecord({ verdict: 'unverifiable' })],
    }), '/records/0/detail/reason'],
    ['evidence.unknown-verdict', 'evidence', () => {
      const rec = makeRecord({ verdict: 'killed' });
      rec.verdict = 'skipped';
      return makeEvidence({ records: [reSign(rec)] });
    }, '/records/0/verdict'],
    ['evidence.rank-extra-property', 'evidence', () => {
      const d = makeEvidence();
      d.records[0].rank = { score: 8.5, blastRadius: 4, tier: 'high', surprise: true };
      return d;
    }, '/records/0/rank'],
    ['evidence.undeclared-killers-without-reason', 'evidence', () => {
      const d = makeEvidence({ records: [makeRecord({ verdict: 'survived' })] });
      d.records[0].detail.escalated = true;
      d.records[0].detail.escalationRuns = [failRun, failRun, failRun];
      d.records[0].detail.undeclaredKillers = ['test/other.test.mjs'];
      return d;
    }, '/records/0/detail/undeclaredKillers'],
    ['evidence.typecheck-hash-not-sha256', 'evidence', () => makeEvidence({
      run: { typecheck: { commandHash: 'not-a-sha256', version: '5.8.0' } },
    }), '/run/typecheck/commandHash'],
    ['evidence.typecheck-reason-without-diagnostics', 'evidence', () => {
      const d = makeEvidence({ run: { typecheck: { commandHash: 'a'.repeat(64), version: '5.8.0' } }, records: [makeRecord({ verdict: 'fault-invalid' })] });
      d.records[0].detail.reason = 'replacement-does-not-typecheck';
      d.records[0].detail.typecheck = 'clean';
      return d;
    }, '/records/0/detail/reason'],
    ['evidence.byrunner-file-not-resolved', 'evidence', () => {
      const d = makeEvidence();
      d.records[0].defenders.byRunner = { vitest: ['test/a.test.mjs'], playwright: ['e2e/other.spec.mjs'] };
      return d;
    }, '/records/0/defenders/byRunner/playwright'],
    ['evidence.discovered-defender-mocks-subject', 'evidence', () => {
      const d = makeEvidence();
      d.records[0].defenders.selectionSource = 'discovery';
      d.records[0].defenders.discovered = true;
      d.records[0].defenders.mocking = ['test/a.test.mjs'];
      return d;
    }, '/records/0/defenders/mocking'],
    ['evidence.attribute-signal-not-a-defender', 'evidence', () => {
      const d = makeEvidence();
      d.records[0].defenders.signals = [{ file: 'tests/test_other.py', signal: 'target-attribute-patched', reason: 'fn' }];
      return d;
    }, '/records/0/defenders/signals'],
    ['evidence.attribute-signal-without-attributes', 'evidence', () => {
      const d = makeEvidence();
      d.records[0].defenders.signals = [{ file: 'test/a.test.mjs', signal: 'target-attribute-patched' }];
      return d;
    }, '/records/0/defenders/signals'],
    ['evidence.contention-without-runners', 'evidence', () => makeEvidence({
      run: { contention: { detected: true, runners: [] } },
    }), '/run/contention/runners'],
    ['evidence.resource-accounting', 'evidence', () => makeEvidence({
      run: { measurements: { elapsedMs: 100, runnerMs: 40, overheadMs: 40 } },
    }), '/run/measurements'],
    ['evidence.assertion-policy-state-contradicts-list', 'evidence', () => {
      const rec = makeRecord({ verdict: 'killed' });
      rec.detail.killKind = 'exception-only';
      rec.detail.probeRuns = [excRun, excRun, excRun];
      return makeEvidence({
        records: [rec],
        assertionPolicy: {
          state: 'passed',
          exceptionOnlyKills: [{ claimId: 'C-001', faultId: 'F1' }],
        },
      });
    }, '/assertionPolicy/state'],
    ['evidence.external-claims-names-its-path', 'evidence', () => makeEvidence({
      run: { claimsSource: { external: true, sha256: 'a'.repeat(64), path: '/secret/testguard.claims.json' } },
    }), '/run/claimsSource'],

    // ── claims (5 rules) ──
    ['claims.parent-traversal', 'claims', () => {
      const d = makeClaims();
      d.claims[0].faults[0].file = '../escape.mjs';
      return d;
    }, '/claims/0/faults/0/file'],
    ['claims.absolute-path', 'claims', () => {
      const d = makeClaims();
      d.claims[0].faults[0].file = '/abs/file.mjs';
      return d;
    }, '/claims/0/faults/0/file'],
    ['claims.missing-provenance', 'claims', () => {
      const d = makeClaims();
      delete d.claims[0].faults[0].producedBy;
      return d;
    }, '/claims/0/faults/0'],
    ['claims.fault-injection-without-a-substitution', 'claims', () => {
      const d = makeClaims();
      delete d.claims[0].faults[0].find;
      return d;
    }, '/claims/0/faults/0'],
    ['claims.method-detail-on-a-specified-method', 'claims', () => {
      const d = makeClaims();
      d.claims[0].faults[0].methodDetail = { extra: true };
      return d;
    }, '/claims/0/faults/0/methodDetail'],

    // ── config (3 rules) ──
    ['config.absolute-path', 'config', () => makeConfig({ python: '/usr/bin/python3' }), '/python'],
    ['config.typecheck-false', 'config', () => makeConfig({ typecheck: false }), '/typecheck'],
    ['config.unknown-key', 'config', () => makeConfig({ unknownKey: 123 }), '/'],

    // ── error (1 rule) ──
    ['error.refusal-exits-three', 'error', () => makeError({
      error: { kind: 'refused', message: 'cannot start', exitCode: 3 },
    }), '/error/exitCode'],

    // ── gate (2 rules) ──
    ['gate.ignore-cover-without-pattern', 'gate', () => makeGate({
      covered: [{ file: 'src/a.mjs', by: 'ignore' }],
      evaluated: 1,
      changed: 1,
    }), '/covered/0/pattern'],
    ['gate.unsupported-language-without-language', 'gate', () => makeGate({
      excluded: [{ file: 'src/a.rs', by: 'unsupported-language' }],
      evaluated: 0,
      changed: 1,
    }), '/excluded/0/language'],

    // ── ignore (2 rules) ──
    ['ignore.missing-reason', 'ignore', () => {
      const d = makeIgnore();
      delete d.entries[0].reason;
      return d;
    }, '/entries/0'],
    ['ignore.short-reason', 'ignore', () => {
      const d = makeIgnore();
      d.entries[0].reason = 'short';
      return d;
    }, '/entries/0/reason'],

    // ── baseline (1 rule) ──
    ['baseline.zero-count', 'baseline', () => makeBaseline({
      fingerprints: { ['a'.repeat(64)]: 0 },
    }), `/fingerprints/${'a'.repeat(64)}`],

    // ── brief (1 rule) ──
    ['brief.unknown-verdict-key', 'brief', () => makeBrief({
      summary: { claims: 1, byVerdict: { mysterious: 1 }, new: 0, baselined: 0 },
    }), '/summary/byVerdict'],

    // ── status (24 rules) ──
    ['status.claim-proven-over-a-survivor', 'status', () => {
      const d = JSON.parse(readFileSync(join(EXAMPLES_DIR, 'status-claim-results.json'), 'utf8'));
      d.run.claims[0].result = 'proven';
      return d;
    }, '/run/claims/0/result'],
    ['status.claim-proven-over-zero-faults', 'status', () => {
      const d = JSON.parse(readFileSync(join(EXAMPLES_DIR, 'status-claim-results.json'), 'utf8'));
      d.run.claims[1].result = 'proven';
      d.run.claims[1].faults = { total: 0, killed: 0, survived: 0, nocover: 0, unverifiable: 0, faultInvalid: 0, timeout: 0, flakyDefender: 0 };
      return d;
    }, '/run/claims/1/result'],
    ['status.claim-unexplained-fault', 'status', () => {
      const d = JSON.parse(readFileSync(join(EXAMPLES_DIR, 'status-claim-results.json'), 'utf8'));
      d.run.claims[0].reasons = [];
      return d;
    }, '/run/claims/0/reasons'],
    ['status.clean-with-new-findings', 'status', () => makeStatus({
      state: 'clean',
      counts: { claims: 1, faults: 1, byVerdict: { survived: 1 }, new: 1, baselined: 0 },
    }), '/state'],
    ['status.invalid-anchor-hidden', 'status', () => makeStatus({
      state: 'unproven',
      invalidFaults: [{ claimId: 'C-001', subjectId: 'F1', file: 'src/a.mjs', reason: 'anchor-missing', hits: 0, expected: 1 }],
      next: { action: 'repair-fault', target: { claimId: 'C-001', subjectId: 'F1', file: 'src/a.mjs' }, command: 'fix anchor', why: 'anchor missing' },
    }), '/state'],
    ['status.unclaimed-hidden-behind-unproven', 'status', () => {
      const d = JSON.parse(readFileSync(join(EXAMPLES_DIR, 'status-scoped-run.json'), 'utf8'));
      d.changes = {
        ref: 'origin/main',
        base: 'a'.repeat(40),
        includeDirty: false,
        changed: 1,
        evaluated: 1,
        excluded: 0,
        uncovered: [{ file: 'src/unclaimed.mjs', kind: 'source', suggestion: 'testguard scaffold src/unclaimed.mjs' }],
        reliedOn: [],
        expired: [],
      };
      return d;
    }, '/state'],
    ['status.empty-selection-finds-something', 'status', () => {
      const d = JSON.parse(readFileSync(join(EXAMPLES_DIR, 'status-changed-empty-selection.json'), 'utf8'));
      d.run.exitCode = 1;
      return d;
    }, '/run/exitCode'],
    ['status.explain-determined-exits-one', 'status', () => {
      const d = JSON.parse(readFileSync(join(EXAMPLES_DIR, 'status-explain.json'), 'utf8'));
      d.run.exitCode = 1;
      return d;
    }, '/run/exitCode'],
    ['status.undetermined-change-exits-zero', 'status', () => {
      const d = JSON.parse(readFileSync(join(EXAMPLES_DIR, 'status-changed-undetermined.json'), 'utf8'));
      d.run.exitCode = 0;
      return d;
    }, '/run/exitCode'],
    ['status.undetermined-change-selected-zero', 'status', () => {
      const d = JSON.parse(readFileSync(join(EXAMPLES_DIR, 'status-changed-undetermined.json'), 'utf8'));
      d.run.scope.selectedCount = 0;
      return d;
    }, '/run/scope/selectedCount'],
    ['status.changed-selected-count-disagrees', 'status', () => {
      const d = JSON.parse(readFileSync(join(EXAMPLES_DIR, 'status-scoped-run.json'), 'utf8'));
      d.run.scope.selectedCount = 0;
      return d;
    }, '/run/scope/selectedCount'],
    ['status.scoped-state-is-a-whole-file-state', 'status', () => {
      const d = JSON.parse(readFileSync(join(EXAMPLES_DIR, 'status-scoped-run.json'), 'utf8'));
      d.run.scope.state = 'unclaimed-changes';
      return d;
    }, '/run/scope/state'],
    ['status.scoped-state-without-next', 'status', () => {
      const d = JSON.parse(readFileSync(join(EXAMPLES_DIR, 'status-scoped-run.json'), 'utf8'));
      delete d.run.scope.next;
      return d;
    }, '/run/scope'],
    ['status.probed-claim-not-matched-by-the-change', 'status', () => {
      const d = JSON.parse(readFileSync(join(EXAMPLES_DIR, 'status-scoped-run.json'), 'utf8'));
      d.run.scope.probedClaims[0] = 'REDACT-999';
      return d;
    }, '/run/scope/probedClaims'],
    ['status.surface-counts-disagree', 'status', () => {
      const d = JSON.parse(readFileSync(join(EXAMPLES_DIR, 'status.json'), 'utf8'));
      d.surface.claimedModules = 1;
      return d;
    }, '/surface'],
    ['status.unsupported-total-disagrees', 'status', () => {
      const d = JSON.parse(readFileSync(join(EXAMPLES_DIR, 'status.json'), 'utf8'));
      d.surface.unsupportedModules.total = 9;
      return d;
    }, '/surface/unsupportedModules/total'],
    ['status.baseline-and-run', 'status', () => makeStatus({
      run: { id: 'r1', evidence: '.testguard/evidence.json', provisional: false, records: 1, newSinceBaseline: 0, exitCode: 0 },
      baseline: { path: '.testguard/baseline.json', frozen: 1 },
    }), '/baseline'],
    ['status.baseline-frozen-and-restamped', 'status', () => makeStatus({
      baseline: { path: '.testguard/baseline.json', frozen: 1, restamped: 'c'.repeat(40) },
    }), '/baseline'],
    ['status.config-file-not-the-constant', 'status', () => makeStatus({
      config: { file: 'wrong.config.json', keys: ['runner'] },
    }), '/config/file'],
    ['status.config-key-not-a-config-key', 'status', () => makeStatus({
      config: { file: 'testguard.config.json', keys: ['notARealKey'] },
    }), '/config/keys/0'],
    ['status.claim-without-file', 'status', () => makeStatus({
      state: 'unclaimed-changes',
      next: { action: 'claim', command: 'testguard scaffold src/a.mjs', why: 'unclaimed' },
    }), '/next/file'],
    ['status.write-test-without-target', 'status', () => makeStatus({
      state: 'unproven',
      next: { action: 'write-test', command: 'write test', why: 'survived' },
    }), '/next/target'],
    ['status.resource-accounting', 'status', () => makeStatus({
      cost: {
        totalRunnerMs: 50,
        sharedDefenders: [],
        defenders: [],
        claims: [],
        measurements: { elapsedMs: 100, runnerMs: 50, overheadMs: 10 },
      },
    }), '/cost/measurements'],
    ['status.external-claims-names-its-path', 'status', () => makeStatus({
      claimsSource: { external: true, sha256: 'a'.repeat(64), path: '/secret/testguard.claims.json' },
    }), '/claimsSource'],
  ];

  for (const [name, kind, build, expectedPath] of cases) {
    it(`rejects ${name} at ${expectedPath}`, () => {
      const res = validate(kind, build());
      expect(res.ok, name).toBe(false);
      expect(res.errors.map((e) => e.path), name).toContain(expectedPath);
    });
  }
});
