// #260: a vitest run may be served by one long-lived vitest process per scratch
// tree. The evidence says whether the run asked (`run.warmRunner`), which
// process served every run (`process`), and how many runs a warm process could
// not vouch for (`run.measurements.warmFallbacks`). The first run of every
// measurement is a fresh process.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { validate } from '../lib/validate.mjs';
const load = (dir, name) => JSON.parse(readFileSync(new URL(`./${dir}/${name}.json`, import.meta.url), 'utf8'));
const paths = (doc) => validate('evidence', doc).errors.map((e) => e.path);

describe('warm runner: evidence', () => {
  it('a run that asked for the warm runner, fresh first, then warm, with a fallback count, conforms', () => {
    const doc = load('examples', 'evidence-warm');
    expect(doc.run.warmRunner).toBe(true);
    expect(doc.records[0].detail.probeRuns.map((run) => run.process)).toEqual(['fresh', 'warm', 'warm']);
    expect(validate('evidence', doc).errors).toEqual([]);
  });
  it('evidence without run.warmRunner (every run a fresh process, the meaning of older evidence) conforms', () => {
    expect(validate('evidence', load('examples', 'evidence-bail')).errors).toEqual([]);
  });
  it('the first probe run of a measured record is a fresh process', () => {
    expect(paths(load('invalid', 'evidence.warm-first-probe-run-warm'))).toEqual(['/records/0/detail/probeRuns/0/process']);
  });
  it('the first baseline run is a fresh process', () => {
    expect(paths(load('invalid', 'evidence.warm-first-baseline-run-warm'))).toEqual(['/records/0/detail/baselineRuns/0/process']);
  });
  it('the first escalation run of a measured record is a fresh process', () => {
    const doc = load('examples', 'evidence-warm');
    doc.records[0].detail.escalationRuns = [{ ...doc.records[0].detail.probeRuns[0], process: 'warm' }];
    expect(paths(doc)).toEqual(['/records/0/detail/escalationRuns/0/process']);
  });
  it('a reused record keeps what its own run said, a warm first run included', () => {
    const doc = load('invalid', 'evidence.warm-first-probe-run-warm');
    doc.records[0].reusedFrom = 'run-20260916-020000';
    expect(paths(doc)).toEqual([]);
  });
  it('under run.warmRunner every run of a measured record says which process served it', () => {
    expect(paths(load('invalid', 'evidence.warm-run-without-process'))).toEqual(['/records/1/detail/probeRuns/2/process']);
  });
  it('process is warm or fresh and nothing else', () => {
    expect(validate('evidence', load('invalid', 'evidence.warm-unknown-process')).ok).toBe(false);
  });
  it('run.warmRunner is only ever true', () => {
    expect(validate('evidence', load('invalid', 'evidence.warm-runner-false')).ok).toBe(false);
  });
  it('process requires run.warmRunner', () => {
    expect(paths(load('invalid', 'evidence.warm-process-without-run-warm-runner'))).toEqual(['/records/0/detail/probeRuns/1/process']);
  });
  it('the fallback count requires run.warmRunner', () => {
    expect(paths(load('invalid', 'evidence.warm-fallbacks-without-warm-runner'))).toEqual(['/run/measurements/warmFallbacks']);
  });
  it('a custom --runner-cmd is never served warm', () => {
    expect(paths(load('invalid', 'evidence.warm-on-a-custom-command'))).toEqual(['/run/warmRunner']);
  });
});
