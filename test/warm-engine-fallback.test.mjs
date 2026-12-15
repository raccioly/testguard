// @req FR-10
// #260: a warm run the engine cannot use is repeated in a fresh process; the
// gate keeps warm out where it does not apply; the warm mode is part of the
// reuse key; sessions end with the probe. See test/helpers/warm-engine.mjs.
import { describe, expect, it } from 'vitest';
import { claimsOf, processes, warmEngine } from './helpers/warm-engine.mjs';

const refuseOnce = { warm: (call, calls) => (calls.filter((c) => c.warm).length === 1 ? { warmFailed: true } : undefined) };
const refuseGated = { warm: () => ({ warmFailed: true, warmGated: true }) };

describe('a warm run that cannot be used', () => {
  const { run } = warmEngine({ script: refuseOnce });
  it('is repeated fresh, counted, recorded as fresh, and the rest of that measurement stays fresh', async () => {
    const { records, evidence, errors, calls } = await run(claimsOf(['KILL']), { warmRunner: true });
    expect(errors).toEqual([]);
    expect(records[0].verdict).toBe('killed');
    expect(processes(records[0], 'baselineRuns')).toEqual(['fresh', 'fresh', 'fresh']);
    expect(evidence.run.measurements.warmFallbacks).toBe(1);
    // The refused call and its fresh repeat are both calls; the repeat carries no warm request and the full budget.
    const refused = calls.findIndex((c) => c.warm);
    expect(calls[refused + 1].warm).toBeNull();
    expect(calls[refused + 1].budgetMs).toBeGreaterThan(0);
  }, 30_000);
});

describe('a warm run refused by a rule (gated)', () => {
  const { run } = warmEngine({ script: refuseGated });
  it('is repeated fresh and is not counted as a fallback', async () => {
    const { records, evidence, errors } = await run(claimsOf(['KILL']), { warmRunner: true });
    expect(errors).toEqual([]);
    expect(records[0].verdict).toBe('killed');
    expect(processes(records[0], 'probeRuns').every((p) => p === 'fresh')).toBe(true);
    expect(evidence.run.measurements.warmFallbacks).toBe(0);
  }, 30_000);
});

describe('the gate', () => {
  const old = warmEngine({ version: '2.1.9' });
  const cmd = warmEngine();
  it('vitest 2 runs fresh, says so, and records nothing', async () => {
    const { run } = old;
    const { calls, evidence, warnings, errors } = await run(claimsOf(['KILL']), { warmRunner: true });
    expect(errors).toEqual([]);
    expect(calls.every((c) => c.warm === null)).toBe(true);
    expect(evidence.run.warmRunner).toBeUndefined();
    expect(warnings.some((w) => w.includes('--warm-runner'))).toBe(true);
  }, 30_000);

  it('a runner command runs fresh', async () => {
    const { run } = cmd;
    const { calls, evidence } = await run(claimsOf(['KILL']), { warmRunner: true, runnerCommand: 'x --out={out} {files}' });
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c.warm === null)).toBe(true);
    expect(evidence.run?.warmRunner).toBeUndefined();
  }, 30_000);
});

describe('fan-out and sessions', () => {
  const { run } = warmEngine({ script: { delayMs: 150 } });
  it('with two fault workers the deferred last run runs fresh solo and every session is ended', async () => {
    const twoKills = {
      schemaVersion: 1,
      claims: [
        claimsOf(['KILL']).claims[0],
        { ...claimsOf(['KILL']).claims[0], id: 'W-KILL-2' },
      ],
    };
    const { records, errors, sessions, evidence } = await run(twoKills, { warmRunner: true, faultWorkers: 2, faultWorkersSource: 'flag', mode: undefined });
    expect(errors).toEqual([]);
    expect(evidence.run.measurements.aloneConfirmRuns).toBeGreaterThan(0);
    for (const kill of records) {
      expect(kill.verdict).toBe('killed');
      expect(processes(kill, 'probeRuns')[0]).toBe('fresh');
      expect(kill.detail.probeRuns[2].alone).toBe(true);
    }
    expect(records.some((kill) => processes(kill, 'probeRuns').join(',') === 'fresh,warm,fresh')).toBe(true);
    for (const s of sessions) expect(s.disposed).toBe(true);
  }, 30_000);
});
