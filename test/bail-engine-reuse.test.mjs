// @req FR-10
// #259: a recorded bailed exception-only kill is reused without the policy and
// measured again under it; --no-bail asks no run to bail and records nothing
// about bail. See test/helpers/bail-engine.mjs.
import { describe, expect, it } from 'vitest';
import { bailEngine } from './helpers/bail-engine.mjs';

const { seenAs, reuseOf } = bailEngine();

describe('bail, reuse and --no-bail', () => {
  it('--no-bail: no call bails, and the evidence says nothing about bail', async () => {
    const { evidence, record, calls } = await seenAs('noBail');
    expect(calls.every((x) => !x.bail)).toBe(true);
    expect(evidence.run.bail).toBeUndefined();
    expect(evidence.run.measurements?.bailReruns).toBeUndefined();
    expect(record.detail.killKind).toBe('assertion');
  }, 30_000);

  it('a recorded bailed exception-only kill is reused without the policy and measured again under it', async () => {
    const reused = await reuseOf('reused', {});
    expect(reused.record.reusedFrom).toBeDefined();
    expect(reused.calls.filter((x) => x.faulted)).toEqual([]);
    const policed = await reuseOf('policed', { requireAssertionKill: true });
    expect(policed.record.reusedFrom).toBeUndefined();
    expect(policed.record.detail.killKind).toBe('assertion');
  }, 30_000);
});
