// @req FR-10
// #260: the warm mode is part of the reuse key. A record measured with warm
// processes is not reused by a run without them, nor the reverse; the same mode
// reuses it. See test/helpers/warm-engine.mjs.
import { describe, expect, it } from 'vitest';
import { claimsOf, warmEngine } from './helpers/warm-engine.mjs';

const { run } = warmEngine();
const claims = () => claimsOf(['KILL']);

describe('reuse and the warm mode', () => {
  it('a warm record is reused by a warm run and by nothing else', async () => {
    const warm = await run(claims(), { warmRunner: true });
    expect(warm.errors).toEqual([]);
    const sameMode = await run(claims(), { warmRunner: true, previous: warm.evidence });
    expect(sameMode.records[0].reusedFrom).toBeDefined();
    const plain = await run(claims(), { previous: warm.evidence });
    expect(plain.records[0].reusedFrom).toBeUndefined();
    expect(plain.calls.length).toBeGreaterThan(0);
  }, 60_000);

  it('a plain record is not reused by a warm run', async () => {
    const plain = await run(claims());
    const warm = await run(claims(), { warmRunner: true, previous: plain.evidence });
    expect(warm.records[0].reusedFrom).toBeUndefined();
    expect(warm.calls.some((c) => c.warm)).toBe(true);
    const again = await run(claims(), { previous: plain.evidence });
    expect(again.records[0].reusedFrom).toBeDefined();
  }, 60_000);
});
