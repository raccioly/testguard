// @req FR-01 FR-13
// @req NFR-08
// Requirements live in docs-canonical/REQUIREMENTS.md; the matrix there must agree with these.
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, basename } from 'node:path';
import { validate, KINDS } from '../lib/validate.mjs';
import { fingerprint } from '../lib/fingerprint.mjs';
import { probit, zCandidates, wilsonInterval, roundTo } from '../lib/wilson.mjs';
import {
  makeClaims, makeEvidence, makeRecord, makeBaseline,
  makeBrief, makeStatus, makeGate, makeIgnore, makeConfig, makeError,
} from './helpers/builders.mjs';
import { costReport } from '../../src/probe/cost.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const load = (dir, f) => JSON.parse(readFileSync(join(here, dir, f), 'utf8'));

describe('claimspec v1 — conformance', () => {
  it('binds the builtin runner source to an actual supported Node version', () => {
    const evidence = load('examples', 'evidence.json');
    evidence.run.runner = { name: 'node-test', source: 'builtin', version: '20.0.0' };
    evidence.run.runners?.push({ name: 'node-test', version: '20.0.0' });
    expect(validate('evidence', evidence).errors).toEqual([]);
    for (const runner of [
      { name: 'node-test', source: 'builtin' },
      { name: 'node-test', source: 'builtin', version: '18.20.8' },
      { name: 'vitest', source: 'builtin', version: '24.18.0' },
    ]) {
      evidence.run.runner = runner;
      expect(validate('evidence', evidence).ok).toBe(false);
    }
  });
  it('records where every resolved runner came from: project, path or builtin; a custom command claims none', () => {
    const evidence = load('examples', 'evidence.json');
    for (const runner of [
      { name: 'vitest', version: '5.0.1', source: 'project' },
      { name: 'unittest', version: 'CPython 3.12.0', source: 'path' },
      { name: 'vitest' },
    ]) {
      evidence.run.runner = runner;
      if (evidence.run.runners) evidence.run.runners[0] = { name: runner.name, ...(runner.version ? { version: runner.version } : {}) };
      expect(validate('evidence', evidence).errors).toEqual([]);
    }
    evidence.run.runner = { name: 'vitest', version: '5.0.1', source: 'global' };
    expect(validate('evidence', evidence).ok).toBe(false);
  });
  it('admits per-fault cost output in status and rejects invalid selection origins', () => {
    const status = load('examples', 'status.json');
    const evidence = load('examples', 'evidence.json');
    status.cost = costReport(evidence.records);
    expect(validate('status', status).errors).toEqual([]);
    status.cost.faults[0].selectionSource = 'fault';
    expect(validate('status', status).errors).toEqual([]);
    status.cost.faults[0].selectionSource = 'guessed';
    expect(validate('status', status).ok).toBe(false);
    delete status.cost.faults;
    for (const d of [...status.cost.defenders, ...status.cost.sharedDefenders]) delete d.faults;
    expect(validate('status', status).errors).toEqual([]);
  });
  it('admits fault overrides and rejects duplicate or malformed defender declarations', () => {
    const claims = load('examples', 'claims.json');
    const fault = claims.claims[0].faults[0];
    fault.defendedBy = ['test/unit.test.mjs'];
    expect(validate('claims', claims).errors).toEqual([]);
    fault.defendedBy = [];
    expect(validate('claims', claims).errors).toEqual([]);
    fault.defendedBy = ['same', 'same'];
    expect(validate('claims', claims).ok).toBe(false);
    fault.defendedBy = [42];
    expect(validate('claims', claims).ok).toBe(false);
  });

  it('validates defender selection origin without rejecting legacy evidence', () => {
    const evidence = load('examples', 'evidence.json');
    const d = evidence.records[0].defenders;
    delete d.selectionSource;
    expect(validate('evidence', evidence).errors).toEqual([]);
    d.selectionSource = 'discovery';
    d.discovered = false;
    expect(validate('evidence', evidence).ok).toBe(false);
    d.selectionSource = 'claim'; d.requested = []; delete d.discovered;
    expect(validate('evidence', evidence).ok).toBe(false);
    d.selectionSource = 'fault'; d.discovered = true;
    expect(validate('evidence', evidence).errors).toEqual([]);
    d.requested = ['test/unit.test.mjs'];
    expect(validate('evidence', evidence).ok).toBe(false);
    delete d.discovered;
    expect(validate('evidence', evidence).errors).toEqual([]);
  });
  it('accounts for descendant-project delegation without calling it coverage or double-counting it', () => {
    const gate = load('examples', 'gate.json');
    gate.nested = [{ project: 'backend', files: ['backend/src/guard.mjs'] }];
    gate.changed++;
    expect(validate('gate', gate).errors).toEqual([]);
    gate.changed--;
    expect(validate('gate', gate).errors.map((e) => e.path)).toContain('/changed');
    gate.changed++;
    gate.nested[0].files = ['src/guard.mjs'];
    expect(validate('gate', gate).errors.map((e) => e.path)).toContain('/nested/0/files');
    gate.nested[0].files = ['backend/src/guard.mjs'];
    gate.covered.push({ file: 'backend/src/guard.mjs', by: 'fault', claimIds: ['C-1'] });
    gate.evaluated++;
    gate.changed++;
    expect(validate('gate', gate).errors.map((e) => e.path)).toContain('/nested/0/files');
    gate.covered.pop(); gate.evaluated--; gate.changed--;
    gate.nested.push({ project: 'backend', files: ['backend/src/second.mjs'] });
    gate.changed++;
    expect(validate('gate', gate).errors.map((e) => e.path)).toContain('/nested/1/project');
  });
  describe('every valid example passes', () => {
    for (const f of readdirSync(join(here, 'examples')).filter((f) => f.endsWith('.json'))) {
      const kind = KINDS.find((k) => f.startsWith(k));
      it(f, () => {
        expect(kind).toBeDefined();
        const result = validate(kind, load('examples', f));
        expect(result.errors).toEqual([]);
        expect(result.ok).toBe(true);
      });
    }
  });

  describe('every invalid example is rejected for the reason its filename names', () => {
    const files = readdirSync(join(here, 'invalid')).filter((f) => f.endsWith('.json'));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const kind = basename(f).split('.')[0];
      it(f, () => {
        const result = validate(kind, load('invalid', f));
        expect(result.ok).toBe(false);
        expect(result.errors.length).toBeGreaterThan(0);
      });
    }
  });

  describe('fingerprint derivation', () => {
    it('is stable and independent of find/replace text', () => {
      const a = fingerprint({ claimId: 'C', subjectId: 'F', file: 'src/x.mjs', verdict: 'survived' });
      expect(a).toMatch(/^[a-f0-9]{64}$/);
      expect(fingerprint({ claimId: 'C', subjectId: 'F', file: 'src/x.mjs', verdict: 'survived' })).toBe(a);
    });
    it('changes when the verdict changes on the same claim+subject', () => {
      const s = fingerprint({ claimId: 'C', subjectId: 'F', file: 'src/x.mjs', verdict: 'survived' });
      const u = fingerprint({ claimId: 'C', subjectId: 'F', file: 'src/x.mjs', verdict: 'unverifiable' });
      expect(u).not.toBe(s);
    });
    it('treats a missing file as the empty string', () => {
      expect(fingerprint({ claimId: 'C', subjectId: 'F', verdict: 'killed' }))
        .toBe(fingerprint({ claimId: 'C', subjectId: 'F', file: '', verdict: 'killed' }));
    });
    it('refuses empty identities', () => {
      expect(() => fingerprint({ claimId: '', subjectId: 'F', verdict: 'killed' })).toThrow(TypeError);
    });
  });

  describe('calibration arithmetic reproduces', () => {
    const base = load('examples', 'calibration.json');
    const withCell = (cell) => ({ ...base, buckets: { ...base.buckets, 'literal-changed': { ...base.buckets['literal-changed'], ...cell } } });

    it('the quantile is accurate past the last place any producer writes', () => {
      expect(probit(0.975)).toBeCloseTo(1.959964, 6);
      expect(probit(0.995)).toBeCloseTo(2.575829, 6);
      expect(probit(0.95)).toBeCloseTo(1.644854, 6);
    });

    it('rejects a truncated bound — the defect the spec example carried before this rule', () => {
      const r = validate('calibration', withCell({ ci: [0.09, 0.37] }));
      expect(r.errors.map((e) => e.path)).toEqual(['/buckets/literal-changed/ci']);
    });

    it('rejects a p that is not positives/n even when it sits inside the interval', () => {
      const r = validate('calibration', withCell({ n: 30, positives: 6, p: 0.25, ci: [0.1, 0.37] }));
      expect(r.errors.map((e) => e.path)).toEqual(['/buckets/literal-changed/p']);
    });

    it('never rejects an honest producer: 4 dp with z = 1.96 (testguard) or 3 dp with the exact quantile (websec)', () => {
      const [exact, textbook] = zCandidates(0.95);
      for (let n = 1; n <= 60; n++) {
        for (let k = 0; k <= n; k++) {
          for (const [z, places] of [[textbook, 4], [exact, 3]]) {
            const [lo, hi] = wilsonInterval(k, n, z).map((v) => roundTo(v, places));
            const r = validate('calibration', { ...base, buckets: { cell: { n, positives: k, p: roundTo(k / n, places), ci: [lo, hi] } } });
            expect(r.errors, `${k}/${n} z=${z} @${places}dp ${JSON.stringify(r.errors)}`).toEqual([]);
          }
        }
      }
    });

    it('holds every value to the document\'s precision, so a trailing zero cannot hide a wrong digit', () => {
      expect(validate('calibration', withCell({ n: 30, positives: 6, p: 0.2, ci: [0.1, 0.37] })).ok).toBe(true);
      const wrong = validate('calibration', withCell({ n: 50, positives: 7, p: 0.14, ci: [0.1, 0.25] }));
      expect(wrong.errors.map((e) => e.path)).toEqual(['/buckets/literal-changed/ci']);
    });
  });

  describe('adoption: websec-validator\'s shipped calibration table, translated field for field', () => {
    const doc = load('examples', 'calibration-websec.json');
    it('conforms with its honesty intact — corpus, caveat, limitation, floor, backoff tier and labelled fallback all survive', () => {
      expect(validate('calibration', doc).errors).toEqual([]);
      expect(doc.source.corpus).toEqual(['VAmPI', 'NodeGoat', 'DVGA']);
      expect(doc.source.caveat).toMatch(/deliberately-vulnerable/);
      expect(doc.minN).toBe(5);
      expect(doc.backoff.map((t) => t.bucketBy)).toEqual(['confidence']);
      expect(doc.fallback).toEqual({ basis: 'uncalibrated-prior', values: { HIGH: 0.85, MEDIUM: 0.5, LOW: 0.25 } });
    });
    it('measures a different event from testguard\'s, so the two can never be merged', () => {
      expect(doc.measures).toBe('finding-real');
      expect(load('examples', 'calibration.json').measures).toBe('escape-missed');
    });
    it('a backoff tier is held to the same arithmetic as the primary', () => {
      const bad = structuredClone(doc);
      bad.backoff[0].buckets.LOW.ci = [0.02, 0.5];
      expect(validate('calibration', bad).errors.map((e) => e.path)).toEqual(['/backoff/0/buckets/LOW/ci']);
    });
    it('a compound bucketBy demands compound keys', () => {
      const bad = structuredClone(doc);
      bad.buckets.sqli = bad.buckets['missing-auth|MEDIUM'];
      expect(validate('calibration', bad).errors.map((e) => e.path)).toEqual(['/buckets/sqli']);
    });
  });

  describe('factory builders and schema/semantic validation across all 9 kinds', () => {
    it('accepts minimal valid documents for every schema kind', () => {
      for (const [kind, doc] of [
        ['claims', makeClaims()],
        ['evidence', makeEvidence()],
        ['baseline', makeBaseline()],
        ['brief', makeBrief()],
        ['status', makeStatus()],
        ['gate', makeGate()],
        ['ignore', makeIgnore()],
        ['config', makeConfig()],
        ['error', makeError()],
      ]) {
        expect(validate(kind, doc).errors, kind).toEqual([]);
      }
    });

    it('keys duplicate evidence records on (claim.id, subject.kind, subject.id, subject.file) and names subject.kind', () => {
      const dupFault = makeEvidence({ records: [makeRecord({ claimId: 'C-1', faultId: 'F1' }), makeRecord({ claimId: 'C-1', faultId: 'F1' })] });
      expect(dupFault.originPolicy).toBeUndefined();
      expect(dupFault.assertionPolicy).toBeUndefined();
      const resFault = validate('evidence', dupFault);
      expect(resFault.ok).toBe(false);
      expect(resFault.errors.some((e) => e.path === '/records/1' && /duplicate record for fault C-1\/F1/.test(e.message))).toBe(true);

      const scanA = {
        ...makeRecord({ claimId: 'C-1', faultId: 'S1', file: 'src/a.mjs' }),
        subject: { kind: 'scan', id: 'S1', description: 'scan check 1', file: 'src/a.mjs', contentHash: 'c'.repeat(64) },
      };
      const scanB = structuredClone(scanA);
      const dupScan = makeEvidence({ records: [scanA, scanB] });
      const resScan = validate('evidence', dupScan);
      expect(resScan.ok).toBe(false);
      expect(resScan.errors.some((e) => e.path === '/records/1' && /duplicate record for scan C-1\/S1/.test(e.message))).toBe(true);

      const diffFile = makeEvidence({
        records: [
          makeRecord({ claimId: 'C-1', faultId: 'F1', file: 'src/a.mjs' }),
          makeRecord({ claimId: 'C-1', faultId: 'F1', file: 'src/b.mjs' }),
        ],
      });
      expect(validate('evidence', diffFile).errors).toEqual([]);

      const diffKind = makeEvidence({
        records: [
          makeRecord({ claimId: 'C-1', faultId: 'S1', file: 'src/a.mjs' }),
          scanA,
        ],
      });
      expect(validate('evidence', diffKind).errors).toEqual([]);
    });

    it('rejects invalid semantic and schema mutations across all 9 kinds', () => {
      const cases = [
        ['claims', (d) => { d.claims.push(structuredClone(d.claims[0])); }, '/claims/1/id'],
        ['claims', (d) => { d.claims[0].faults.push(structuredClone(d.claims[0].faults[0])); }, '/claims/0/faults/1/id'],
        ['claims', (d) => { d.claims[0].faults[0].replace = d.claims[0].faults[0].find; }, '/claims/0/faults/0/replace'],
        ['claims', (d) => { d.claims[0].faults[0].expectHits = 1; d.claims[0].faults[0].occurrence = 2; }, '/claims/0/faults/0/occurrence'],
        ['evidence', (d) => { d.records[0].fingerprint = '0'.repeat(64); }, '/records/0/fingerprint'],
        ['evidence', (d) => { d.run.measurements = { elapsedMs: 100, runnerMs: 20, overheadMs: 10 }; }, '/run/measurements'],
        ['evidence', (d) => { d.run.serial = true; d.run.workers = 2; }, '/run/workers'],
        ['evidence', (d) => { d.run.faultWorkers = 2; d.run.mode = 'in-place'; }, '/run/faultWorkers'],
        ['evidence', (d) => { d.run.runner = { name: 'custom-command' }; }, '/run/runner'],
        ['evidence', (d) => { d.run.runner = { name: 'custom-command', commandHash: 'a'.repeat(64), version: '1.0.0' }; }, '/run/runner'],
        ['baseline', (d) => { d.fingerprints = { 'not-a-hash': 1 }; }, '/fingerprints'],
        ['brief', (d) => { d.text = 'wrong heading'; }, '/text'],
        ['brief', (d) => { d.summary.new = 2; }, '/summary'],
        ['status', (d) => { d.next.action = 'repair-fault'; }, '/next/target'],
        ['status', (d) => { d.state = 'no-claims'; d.counts.claims = 1; }, '/counts/claims'],
        ['gate', (d) => { d.evaluated = 99; }, '/evaluated'],
        ['gate', (d) => { d.changed = 99; }, '/changed'],
        ['ignore', (d) => { d.entries[0] = { kind: 'claim', pattern: 'src/**', reason: 'valid ignore reason' }; }, '/entries/0/pattern'],
        ['ignore', (d) => { d.entries[0] = { kind: 'fault', pattern: 'C-001', reason: 'valid ignore reason' }; }, '/entries/0/pattern'],
        ['config', (d) => { d.runner = 'maven'; }, '/runner'],
        ['error', (d) => { d.error.kind = 'usage'; d.error.exitCode = 2; }, '/error/exitCode'],
      ];
      const builders = {
        claims: makeClaims, evidence: makeEvidence, baseline: makeBaseline,
        brief: makeBrief, status: makeStatus, gate: makeGate,
        ignore: makeIgnore, config: makeConfig, error: makeError,
      };
      for (const [kind, mutate, expectedPath] of cases) {
        const doc = builders[kind]();
        mutate(doc);
        const res = validate(kind, doc);
        expect(res.ok, `${kind} -> ${expectedPath}`).toBe(false);
        expect(res.errors.map((e) => e.path), `${kind} -> ${expectedPath}`).toContain(expectedPath);
      }
    });

    it('rejects gate pass with uncovered, stripped fault-injection proof, typecheck violations, writeBoundary extras, and out-of-scope targets', () => {
      // 1. gate: uncovered file with exitCode 0
      const gateUncovered = makeGate({
        evaluated: 2,
        changed: 2,
        uncovered: [{ file: 'src/b.mjs', kind: 'source', suggestion: 'testguard scaffold src/b.mjs' }],
        exitCode: 0,
      });
      const gateRes = validate('gate', gateUncovered);
      expect(gateRes.ok).toBe(false);
      expect(gateRes.errors.map((e) => e.path)).toContain('/exitCode');

      // 2. evidence (fault-injection): missing defenders / missing inputs
      for (const field of ['defenders', 'inputs']) {
        const ev = makeEvidence();
        delete ev.records[0][field];
        const res = validate('evidence', ev);
        expect(res.ok).toBe(false);
        expect(res.errors.map((e) => e.path)).toContain(`/records/0/${field}`);
      }

      // 3. evidence (fault-injection): detail.methodDetail junk drawer
      const evJunk = makeEvidence();
      evJunk.records[0].detail.methodDetail = { rule: 'disallowed' };
      const junkRes = validate('evidence', evJunk);
      expect(junkRes.ok).toBe(false);
      expect(junkRes.errors.map((e) => e.path)).toContain('/records/0/detail/methodDetail');

      // 4. evidence (typecheck): F1..F5 invariants
      const tcHeader = { commandHash: 'a'.repeat(64), version: '5.8.0' };
      const evTcNoRun = makeEvidence();
      evTcNoRun.records[0].detail.typecheck = 'clean';
      expect(validate('evidence', evTcNoRun).errors.map((e) => e.path)).toContain('/records/0/detail/typecheck');

      const makeTcDiag = (recOverrides = {}) => {
        const rec = makeRecord({ verdict: 'fault-invalid', ...recOverrides });
        rec.detail.reason = 'replacement-does-not-typecheck';
        rec.detail.typecheck = 'diagnostics';
        rec.detail.message = 'src/a.mjs(1,1): error TS2322';
        return makeEvidence({ run: { typecheck: tcHeader }, records: [rec] });
      };
      // diagnostics with non-empty test runs (baselineRuns or probeRuns)
      const evTcWithRuns = makeTcDiag();
      expect(validate('evidence', evTcWithRuns).errors.map((e) => e.path)).toContain('/records/0/detail');
      const evTcWithProbe = makeTcDiag();
      evTcWithProbe.records[0].detail.baselineRuns = [];
      evTcWithProbe.records[0].detail.probeRuns = [{ outcome: 'fail', tests: { total: 1, passed: 0, failed: 1 }, assertionFailures: 1, exceptionFailures: 0, durationMs: 5 }];
      expect(validate('evidence', evTcWithProbe).errors.map((e) => e.path)).toContain('/records/0/detail');

      // diagnostics with non-fault-invalid verdict
      const evTcKilled = makeEvidence({ run: { typecheck: tcHeader } });
      evTcKilled.records[0].detail.typecheck = 'diagnostics';
      evTcKilled.records[0].detail.message = 'err';
      expect(validate('evidence', evTcKilled).errors.map((e) => e.path)).toContain('/records/0/detail/typecheck');

      // timeout with wrong verdict
      const evTcTimeout = makeEvidence({ run: { typecheck: tcHeader }, records: [makeRecord({ verdict: 'fault-invalid' })] });
      evTcTimeout.records[0].detail.typecheck = 'timeout';
      evTcTimeout.records[0].detail.baselineRuns = [];
      expect(validate('evidence', evTcTimeout).errors.map((e) => e.path)).toContain('/records/0/detail/typecheck');

      // diagnostics without detail.message
      const evTcNoMsg = makeTcDiag();
      evTcNoMsg.records[0].detail.baselineRuns = [];
      delete evTcNoMsg.records[0].detail.message;
      expect(validate('evidence', evTcNoMsg).errors.map((e) => e.path)).toContain('/records/0/detail/message');

      // 5. evidence: extra host field under run.writeBoundary
      const evWrite = makeEvidence({ run: { writeBoundary: { scratchDir: 'default', scratchPath: '/tmp/host' } } });
      expect(validate('evidence', evWrite).ok).toBe(false);

      // 6. status: run.scope.next.target naming a claim outside probedClaims
      const scopedStatus = makeStatus({
        run: {
          id: 'run-1',
          evidence: '.testguard/evidence.json',
          provisional: false,
          records: 1,
          newSinceBaseline: 0,
          exitCode: 0,
          claims: [{
            id: 'C-001',
            result: 'proven',
            faults: { total: 1, killed: 1, survived: 0, nocover: 0, unverifiable: 0, faultInvalid: 0, timeout: 0, flakyDefender: 0 },
            reasons: [],
          }],
          scope: {
            requestedClaims: ['C-001'],
            requestedCount: 1,
            probedClaims: ['C-001'],
            probedCount: 1,
            state: 'unproven',
            next: { action: 'write-test', target: { claimId: 'C-001', subjectId: 'F1', file: 'src/a.mjs', verdict: 'survived' }, command: 'testguard admit', why: 'F1 survived.' },
          },
        },
      });
      expect(validate('status', scopedStatus).errors).toEqual([]);
      scopedStatus.run.scope.next.target.claimId = 'C-999';
      expect(validate('status', scopedStatus).errors.map((e) => e.path)).toContain('/run/scope/next/target/claimId');
    });
  });

  it('rejects an unknown kind', () => {
    expect(() => validate('scores', {})).toThrow(RangeError);
  });
});
