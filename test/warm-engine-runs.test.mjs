// @req FR-10
// #260: which runs the engine lets a warm process serve, and what the evidence
// says about it. See test/helpers/warm-engine.mjs.
import { describe, expect, it } from 'vitest';
import { CommandBudget } from '../src/command-budget.mjs';
import { claimsOf, processes, warmEngine } from './helpers/warm-engine.mjs';

const { run } = warmEngine();

describe('the engine with --warm-runner', () => {
  it('a kill rests on a fresh first run: baseline and probe runs are fresh, warm, warm', async () => {
    const { records, errors, evidence } = await run(claimsOf(['KILL']), { warmRunner: true });
    expect(errors).toEqual([]);
    expect(records[0].verdict).toBe('killed');
    expect(processes(records[0], 'baselineRuns')).toEqual(['fresh', 'warm', 'warm']);
    expect(processes(records[0], 'probeRuns')).toEqual(['fresh', 'warm', 'warm']);
    expect(evidence.run.warmRunner).toBe(true);
    expect(evidence.run.measurements.warmFallbacks).toBe(0);
  }, 30_000);

  it('a survivor is measured with fresh processes, the negative control too; escalation kills rest on a fresh first run', async () => {
    const { records, errors, calls } = await run(claimsOf(['SURVIVE', 'SUBTLE']), { warmRunner: true, escalate: true });
    expect(errors).toEqual([]);
    const [survive, subtle] = records;
    expect(survive.verdict).toBe('survived');
    expect(processes(survive, 'probeRuns')).toEqual(['fresh', 'fresh', 'fresh']);
    expect(processes(survive, 'escalationRuns')).toEqual(['fresh']);
    expect(processes(subtle, 'probeRuns')).toEqual(['fresh', 'fresh', 'fresh']);
    expect(processes(subtle, 'escalationRuns')).toEqual(['fresh', 'warm', 'warm']);
    expect(subtle.detail.undeclaredKillers).toEqual(['test/other.test.mjs::other']);
    // The negative control never asks for a warm run.
    expect(calls.filter((c) => !c.warm && c.control).length).toBeGreaterThan(0);
  }, 30_000);

  it('the first call of every measurement carries no warm request; every later call of a kill or baseline does', async () => {
    const { calls } = await run(claimsOf(['KILL']), { warmRunner: true });
    const faulted = calls.filter((c) => c.faulted);
    expect(faulted.map((c) => c.warm !== null)).toEqual([false, true, true]);
    const clean = calls.filter((c) => !c.faulted);
    expect(clean.map((c) => c.warm !== null)).toEqual([false, true, true]);
  }, 30_000);

  it('a warm request names the fault target and the content the engine wrote', async () => {
    const { calls } = await run(claimsOf(['KILL']), { warmRunner: true });
    const faulted = calls.filter((c) => c.faulted && c.warm);
    expect(faulted.length).toBe(2);
    for (const c of faulted) {
      expect(c.warm.target.file).toBe('src/f.mjs');
      expect(c.warm.target.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(new Set(faulted.map((c) => c.warm.target.sha256)).size).toBe(1);
    expect(faulted[0].warm.session).toBeDefined();
  }, 30_000);

  it('with warmRunner false nothing is asked and nothing is recorded', async () => {
    const { calls, evidence, records, errors } = await run(claimsOf(['KILL', 'SURVIVE']), { warmRunner: false });
    expect(errors).toEqual([]);
    expect(calls.every((c) => c.warm === null)).toBe(true);
    expect(evidence.run.warmRunner).toBeUndefined();
    expect(evidence.run.measurements.warmFallbacks).toBeUndefined();
    expect(JSON.stringify(records)).not.toContain('"process"');
  }, 30_000);

  it('a bailed kill is measured again from a fresh first run', async () => {
    const { records, errors } = await run(claimsOf(['KILL']), { warmRunner: true, bail: true });
    expect(errors).toEqual([]);
    expect(processes(records[0], 'probeRuns')).toEqual(['fresh', 'warm', 'warm']);
  }, 30_000);

  it('a run cut short by its command budget still says it asked for warm runs', async () => {
    let now = 0;
    const budget = new CommandBudget(60_000, { now: () => now });
    const seen = new Set();
    const onStage = ({ claimId, stage }) => {
      if (stage !== 'probe' || seen.has(claimId)) return;
      seen.add(claimId);
      if (seen.size === 2) now = 60_001; // the deadline passes while the second fault is in flight
    };
    const { evidence, errors } = await run(claimsOf(['KILL', 'SURVIVE']), { warmRunner: true, commandBudget: budget, partialOnBudget: true, onStage });
    expect(errors).toEqual([]);
    expect(evidence.run.budget.exhausted).toBe(true);
    expect(evidence.run.warmRunner).toBe(true);
  }, 30_000);
});

describe('warm-runner baseline flake fallback', () => {
  const failSecond = warmEngine({
    script: {
      warm: (call, calls) => (!call.faulted && !call.control && calls.length === 2
        ? { run: { outcome: 'fail', tests: { total: 2, passed: 1, failed: 1 }, assertionFailures: 1, exceptionFailures: 0, durationMs: 1 }, timeouts: 0, failedTests: ['test/f.test.mjs::calls f'], provenance: {}, warm: true }
        : undefined),
    },
  });

  it('drops to fresh processes after a warm baseline run fails', async () => {
    const { records, errors } = await failSecond.run(claimsOf(['KILL']), { warmRunner: true });
    expect(errors).toEqual([]);
    expect(records[0].verdict).toBe('flaky-defender');
    expect(processes(records[0], 'baselineRuns')).toEqual(['fresh', 'warm', 'fresh']);
  }, 30_000);
});

describe('warm-runner escalation fallback', () => {
  const errSecondEscalation = warmEngine({
    script: {
      warm: (call, calls) => (call.subtle && call.all && calls.filter((c) => c.all).length === 2
        ? { run: { outcome: 'error', tests: { total: 1, passed: 0, failed: 0 }, assertionFailures: 0, exceptionFailures: 0, durationMs: 1 }, timeouts: 0, loadMessage: 'oops', failedTests: ['test/other.test.mjs::other'], provenance: {}, warm: true }
        : undefined),
    },
  });

  it('drops to fresh escalation runs once an earlier escalation outcome is not a failure', async () => {
    const { records, errors } = await errSecondEscalation.run(claimsOf(['SUBTLE']), { warmRunner: true, escalate: true });
    expect(errors).toEqual([]);
    expect(processes(records[0], 'escalationRuns')).toEqual(['fresh', 'warm', 'fresh']);
  }, 30_000);
});
