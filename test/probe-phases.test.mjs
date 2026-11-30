// @req NFR-03
import { describe, it, expect } from 'vitest';
import { createPhases, phaseLog, renderPhases, PHASES } from '../src/probe/phases.mjs';

const clock = (...ticks) => () => ticks.shift();

describe('pre-flight phase timing (#283)', () => {
  it('reports one span per call and sums them per phase', () => {
    const seen = [];
    const phases = createPhases((e) => seen.push(e), clock(0, 5, 10, 40, 50, 52));
    expect(phases.time('extra-tree', () => 'a')).toBe('a');
    expect(phases.time('extra-tree', () => 'b')).toBe('b');
    expect(phases.time('dirty-status', () => 'c')).toBe('c');
    expect(seen).toEqual([{ phase: 'extra-tree', ms: 5 }, { phase: 'extra-tree', ms: 30 }, { phase: 'dirty-status', ms: 2 }]);
    expect(phases.totals().get('extra-tree')).toEqual({ ms: 35, count: 2 });
  });

  it('times a span that throws, and lets the error through', () => {
    const seen = [];
    const phases = createPhases((e) => seen.push(e), clock(0, 7));
    expect(() => phases.time('scratch-tree', () => { throw new Error('no git'); })).toThrow('no git');
    expect(seen).toEqual([{ phase: 'scratch-tree', ms: 7 }]);
  });

  it('times an async span from its start to its settlement, resolved or rejected', async () => {
    const seen = [];
    const phases = createPhases((e) => seen.push(e), clock(0, 9, 10, 14));
    await expect(phases.time('runner-discovery', async () => 'ok')).resolves.toBe('ok');
    await expect(phases.time('runner-discovery', async () => { throw new Error('discovery failed'); })).rejects.toThrow('discovery failed');
    expect(seen).toEqual([{ phase: 'runner-discovery', ms: 9 }, { phase: 'runner-discovery', ms: 4 }]);
  });

  it('does not time an async span before it settles', async () => {
    const seen = [];
    const phases = createPhases((e) => seen.push(e), clock(0, 5));
    let settle;
    const pending = phases.time('runner-discovery', () => new Promise((resolve) => { settle = resolve; }));
    expect(seen).toEqual([]);
    settle('done');
    await pending;
    expect(seen).toEqual([{ phase: 'runner-discovery', ms: 5 }]);
  });

  it('prints the phases in the order a command meets them, with a count only above one', () => {
    const log = phaseLog();
    for (const [phase, ms] of [['first-runner', 100], ['scratch-tree', 500], ['extra-tree', 1000], ['extra-tree', 1000], ['dirty-status', 20]]) log.onPhase({ phase, ms });
    expect(log.render()).toBe([
      'phases:',
      '  dirty-status        0.0s',
      '  scratch-tree        0.5s',
      '  extra-tree          2.0s (2x)',
      '  first-runner        0.1s',
    ].join('\n'));
  });

  it('marks a span measured elsewhere, such as the wait before the first run', () => {
    const log = phaseLog();
    const phases = createPhases(log.onPhase);
    phases.mark('to-first-runner', 2500);
    expect(log.render()).toBe('phases:\n  to-first-runner     2.5s');
    expect(phases.totals().get('to-first-runner')).toEqual({ ms: 2500, count: 1 });
  });

  it('prints nothing when no phase happened', () => {
    expect(phaseLog().render()).toBe('');
    expect(renderPhases(new Map())).toBe('');
  });

  it('names every phase the issue asks for', () => {
    expect(PHASES).toEqual(['dirty-status', 'runner-discovery', 'defender-resolution', 'scratch-tree', 'extra-tree', 'first-runner', 'to-first-runner']);
  });
});
