// @req FR-10
// #259: under --require-assertion-kill a bailed exception-only kill is measured
// again with every test, with one and with two fault workers. See
// test/helpers/bail-engine.mjs.
import { describe, expect, it } from 'vitest';
import { bailEngine } from './helpers/bail-engine.mjs';

const { seenAs } = bailEngine();

describe('the assertion policy and bailed runs', () => {
  it.each([['one fault worker', 'policy'], ['two fault workers', 'fanOut']])('(%s) a bailed exception-only kill is measured again without bail', async (_, key) => {
    const { evidence, record, calls } = await seenAs(key);
    expect(evidence.run.measurements.bailReruns).toBe(1);
    expect(record.verdict).toBe('killed');
    expect(record.detail.killKind).toBe('assertion');
    expect(record.detail.probeRuns.some((p) => p.bailed)).toBe(false);
    expect(record.detail.probeRuns.some((p) => 'unbailed' in p)).toBe(false);
    expect(calls.filter((x) => x.faulted && !x.bail).length).toBeGreaterThanOrEqual(2);
    expect(calls.filter((x) => !x.faulted).every((x) => !x.bail)).toBe(true);
  }, 30_000);
});
