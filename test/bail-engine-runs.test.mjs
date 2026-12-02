// @req FR-10
// #259: only a run with the fault applied is asked to bail, never a baseline,
// and the run block says so (run.bail, run.measurements.bailReruns). The kind is
// decided on a full run, with or without the policy. See test/helpers/bail-engine.mjs.
import { describe, expect, it } from 'vitest';
import { bailEngine } from './helpers/bail-engine.mjs';

const { seenAs } = bailEngine();

describe('the engine with bail', () => {
  it('only a run with the fault applied is asked to bail; a baseline never is', async () => {
    const { calls } = await seenAs('plain');
    expect(calls.some((x) => x.faulted && x.bail)).toBe(true);
    expect(calls.filter((x) => !x.faulted).length).toBeGreaterThan(0);
    expect(calls.filter((x) => !x.faulted).every((x) => !x.bail)).toBe(true);
  }, 30_000);

  it('even without the policy, a bailed exception-only kill is measured again, and the run block says so', async () => {
    const { evidence, record } = await seenAs('plain');
    expect(evidence.run.bail).toBe(true);
    expect(evidence.run.measurements.bailReruns).toBe(1);
    expect(record.verdict).toBe('killed');
    expect(record.detail.killKind).toBe('assertion');
    expect(record.detail.probeRuns.some((p) => p.bailed)).toBe(false);
  }, 30_000);
});
