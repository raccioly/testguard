// #259: a probe run (fault applied) may stop at its first failing test. The
// evidence says which runs did (`bailed`) and whether the run asked for it
// (`run.bail`); baselines and escalation always run every test.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { validate } from '../lib/validate.mjs';
const load = (dir, name) => JSON.parse(readFileSync(new URL(`./${dir}/${name}.json`, import.meta.url), 'utf8'));
const paths = (doc) => validate('evidence', doc).errors.map((e) => e.path);

describe('bail — evidence', () => {
  it('a run that asked probe runs to bail, with bailed probe runs and a re-run count, conforms', () => {
    const doc = load('examples', 'evidence-bail');
    expect(doc.run.bail).toBe(true);
    expect(doc.records.every((r) => r.detail.probeRuns.every((run) => run.bailed === true))).toBe(true);
    expect(validate('evidence', doc).errors).toEqual([]);
  });
  it('evidence without run.bail (every probe run ran every test, the meaning of older evidence) conforms', () => {
    expect(validate('evidence', load('examples', 'evidence-kill-kinds')).errors).toEqual([]);
  });
  it('bailed is only ever true', () => {
    const doc = load('examples', 'evidence-bail');
    doc.records[0].detail.probeRuns[0].bailed = false;
    expect(validate('evidence', doc).ok).toBe(false);
  });
  it('a baseline run never bails', () => {
    expect(paths(load('invalid', 'evidence.bailed-baseline-run'))).toEqual(['/records/0/detail/baselineRuns/1/bailed']);
  });
  it('an escalation run never bails', () => {
    expect(paths(load('invalid', 'evidence.bailed-escalation-run'))).toEqual(['/records/0/detail/escalationRuns/0/bailed']);
  });
  it('a bailed probe run measured by this run requires run.bail; a reused one keeps what its own run said', () => {
    const doc = load('invalid', 'evidence.bailed-probe-run-without-run-bail');
    expect(paths(doc)).toEqual(['/records/0/detail/probeRuns', '/records/1/detail/probeRuns', '/records/2/detail/probeRuns']);
    doc.records.forEach((r) => { r.reusedFrom = 'run-20260916-020000'; });
    expect(paths(doc).filter((p) => p.endsWith('/probeRuns'))).toEqual([]);
  });
  it('the re-run count requires run.bail', () => {
    expect(paths(load('invalid', 'evidence.bail-reruns-without-bail'))).toEqual(['/run/measurements/bailReruns']);
  });
  it('a custom --runner-cmd never bails', () => {
    expect(paths(load('invalid', 'evidence.bail-on-a-custom-command'))).toEqual(['/run/bail']);
  });
});
