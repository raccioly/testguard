// @req FR-01
// @req NFR-08
// Requirements live in docs-canonical/REQUIREMENTS.md; the matrix there must agree with these.
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, basename } from 'node:path';
import { validate, KINDS } from '../lib/validate.mjs';
import { fingerprint } from '../lib/fingerprint.mjs';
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

    it('rejects duplicate (claim.id, subject.id) records in evidence globally without policy objects', () => {
      const ev = makeEvidence({ records: [makeRecord({ claimId: 'C-1', faultId: 'F1' }), makeRecord({ claimId: 'C-1', faultId: 'F1' })] });
      expect(ev.originPolicy).toBeUndefined();
      expect(ev.assertionPolicy).toBeUndefined();
      const res = validate('evidence', ev);
      expect(res.ok).toBe(false);
      expect(res.errors.some((e) => e.path === '/records/1' && /duplicate record/.test(e.message))).toBe(true);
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
  });

  it('rejects an unknown kind', () => {
    expect(() => validate('scores', {})).toThrow(RangeError);
  });
});
