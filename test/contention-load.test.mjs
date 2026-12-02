// @req NFR-06
// Other test runners halve an automatic fault-worker count only when they
// really load the CPU (#301). An idle watcher or an IDE test server does not.
// Pure: every measurement is injected, no real process is started.
import { describe, it, expect } from 'vitest';
import {
  BUSY_RUNNER_PERCENT, CONTENDED_PERCENT, contendedBy, detectContention, parseProcStat, parsePsCpu,
  probeContention, recordedContention, sampleCpu, timeoutContentionNote, contentionWarning,
} from '../src/probe/contention.mjs';
import { contentionRoundDown } from '../src/probe/fan-out.mjs';

const fakePs = (stdout, status = 0) => () => ({ status, stdout });
const live = () => true;

describe('the thresholds', () => {
  it('a runner loads the CPU from 10% of one core, the machine is contended from 25% of one core in all', () => {
    expect(BUSY_RUNNER_PERCENT).toBe(10);
    expect(CONTENDED_PERCENT).toBe(25);
  });
});

describe('contendedBy: one number per runner, null when it could not be measured', () => {
  it('an idle watcher does not contend', () => {
    expect(contendedBy([0.5])).toBe(false);
  });
  it('one busy runner contends', () => {
    expect(contendedBy([80])).toBe(true);
  });
  it('two runners at 6% each (12% in all) do not; two at 15% each (30%) do', () => {
    expect(contendedBy([6, 6])).toBe(false);
    expect(contendedBy([15, 15])).toBe(true);
  });
  it('only runners at or above the per-runner threshold are summed', () => {
    expect(contendedBy([9.9, 9.9, 9.9])).toBe(false); // 29.7% in all, none of it from a loading runner
    expect(contendedBy([10, 10])).toBe(false); // 20%
    expect(contendedBy([10, 14.9])).toBe(false); // 24.9%
    expect(contendedBy([10, 15])).toBe(true); // 25%
    expect(contendedBy([24.9])).toBe(false);
    expect(contendedBy([25])).toBe(true);
  });
  it('a runner that could not be measured counts as busy, whatever the others do', () => {
    expect(contendedBy([null])).toBe(true);
    expect(contendedBy([0.1, null])).toBe(true);
    expect(contendedBy([undefined])).toBe(true);
    expect(contendedBy([Number.NaN])).toBe(true);
  });
  it('no runner, no contention', () => {
    expect(contendedBy([])).toBe(false);
  });
});

describe('contentionRoundDown follows busy, not presence', () => {
  it('halves an automatic count only when busy', () => {
    expect(contentionRoundDown({ faultWorkers: 4, source: 'auto' }, true)).toBe(2);
    expect(contentionRoundDown({ faultWorkers: 4, source: 'auto' }, false)).toBe(4);
    expect(contentionRoundDown({ faultWorkers: 1, source: 'auto' }, true)).toBe(1);
  });
  it('never changes a count somebody chose', () => {
    for (const source of ['flag', 'env', 'config', 'serial', 'in-place', 'runner']) {
      expect(contentionRoundDown({ faultWorkers: 4, source }, true)).toBe(4);
    }
  });
});

describe('detectContention measures what each runner costs', () => {
  const PS = '  501 1 S node /r/node_modules/vitest/vitest.mjs --watch\n  502 1 S node /r/node_modules/jest/bin/jest.js\n';
  const detect = (cpuByPid) => detectContention({
    platform: 'darwin', run: fakePs(PS), self: 1000, alive: live,
    sample: (pids) => new Map(pids.map((pid) => [pid, cpuByPid[pid] ?? null])),
  });

  it('an idle watcher (0.5%) is detected but not busy', () => {
    const c = detect({ 501: 0.5, 502: 0.5 });
    expect(c.detected).toBe(true);
    expect(c.busy).toBe(false);
    expect(c.runners.map((r) => r.cpu)).toEqual([0.5, 0.5]);
  });
  it('one busy runner (80%) is busy', () => {
    expect(detect({ 501: 80, 502: 0 }).busy).toBe(true);
  });
  it('two runners at 6% each are not busy; two at 15% each are', () => {
    expect(detect({ 501: 6, 502: 6 }).busy).toBe(false);
    expect(detect({ 501: 15, 502: 15 }).busy).toBe(true);
  });
  it('an unknown cpu is busy, and is reported as null', () => {
    const c = detect({ 501: 0.5 });
    expect(c.busy).toBe(true);
    expect(c.runners.map((r) => r.cpu)).toEqual([0.5, null]);
  });
  it('a sampler that throws is an unknown cpu, never a failed probe', () => {
    const c = detectContention({ platform: 'darwin', run: fakePs(PS), self: 1000, alive: live, sample: () => { throw new Error('nope'); } });
    expect(c.detected).toBe(true);
    expect(c.busy).toBe(true);
  });
  it('measures nothing when there is nothing to measure', () => {
    let called = false;
    const c = detectContention({ platform: 'darwin', run: fakePs('  1 1 S -zsh\n'), self: 1000, alive: live, sample: () => { called = true; return new Map(); } });
    expect(c).toEqual({ detected: false, busy: false, runners: [] });
    expect(called).toBe(false);
  });
});

describe('what is shown and recorded', () => {
  const idle = { detected: true, busy: false, runners: [{ pid: 7, command: 'vitest --watch', cpu: 0.4 }] };
  it('the evidence record keeps its shape: pid and command, no cpu and no busy flag', () => {
    expect(recordedContention(idle)).toEqual({ detected: true, runners: [{ pid: 7, command: 'vitest --watch' }] });
  });
  it('a timeout beside idle runners is not blamed on them; unknown or busy still is', () => {
    expect(timeoutContentionNote(idle)).toBe('');
    expect(timeoutContentionNote({ ...idle, busy: true })).toMatch(/busy on this machine/);
    expect(timeoutContentionNote({ detected: true, runners: idle.runners })).toMatch(/busy on this machine/);
  });
  it('the warning names a measured load', () => {
    expect(contentionWarning({ ...idle, busy: true, runners: [{ pid: 7, command: 'x', cpu: 80.4 }] })).toContain('pid 7 at 80% of a core');
    expect(contentionWarning({ ...idle, busy: true, runners: [{ pid: 7, command: 'x', cpu: null }] })).toContain('(pid 7)');
  });
});

describe('the parsers', () => {
  it('parseProcStat returns utime + stime in ticks, also for a command name with spaces and parentheses', () => {
    const line = (comm) => `42 ${comm} S 1 42 42 0 -1 4194560 100 0 0 0 30 12 0 0 20 0 1 0 1000 1000 100 18446744073709551615`;
    expect(parseProcStat(line('(node)'))).toBe(42);
    expect(parseProcStat(line('(a b) c)'))).toBe(42);
  });
  it('parseProcStat gives null for anything that is not a stat line', () => {
    expect(parseProcStat('')).toBeNull();
    expect(parseProcStat('garbage')).toBeNull();
    expect(parseProcStat('1 (x) S 1 2')).toBeNull();
    expect(parseProcStat(null)).toBeNull();
  });
  it('parsePsCpu reads "pid cpu" rows and skips the rest', () => {
    const m = parsePsCpu('  501  80.5\n  502   0.0\nnot a row\n  503 abc\n');
    expect([...m]).toEqual([[501, 80.5], [502, 0]]);
  });
});

describe('sampleCpu', () => {
  const stat = (ticks) => `9 (node) S 1 9 9 0 -1 0 0 0 0 0 ${ticks} 0 0 0 20 0 1 0 1 1 1 1`;

  it('on Linux: ticks between two reads over the elapsed time, as a percent of one core', () => {
    const reads = { 1: [stat(0), stat(25)], 2: [stat(100), stat(100)] };
    let clock = 0;
    const out = sampleCpu([1, 2], {
      platform: 'linux', hz: 100,
      readStat: (pid) => reads[pid].shift(),
      now: () => clock,
      sleep: (ms) => { clock += ms; },
    });
    expect(out.get(1)).toBeCloseTo(100, 5); // 25 ticks = 0.25 s over 0.25 s
    expect(out.get(2)).toBe(0);
  });
  it('on Linux: a process it cannot read, before or after, is unknown', () => {
    const reads = { 1: [null], 2: [stat(1), null] };
    const out = sampleCpu([1, 2], { platform: 'linux', hz: 100, readStat: (pid) => reads[pid].shift() ?? null, now: () => 0, sleep: () => {} });
    expect(out.get(1)).toBeNull();
    expect(out.get(2)).toBeNull();
  });
  it('on Linux: a window that did not advance is unknown, not zero', () => {
    const out = sampleCpu([1], { platform: 'linux', hz: 100, readStat: () => stat(5), now: () => 0, sleep: () => {} });
    expect(out.get(1)).toBeNull();
  });
  it('on macOS: ps %cpu; a pid ps did not list is unknown', () => {
    const out = sampleCpu([501, 502], { platform: 'darwin', run: fakePs('  501  80.5\n') });
    expect(out.get(501)).toBe(80.5);
    expect(out.get(502)).toBeNull();
  });
  it('on macOS: ps listing the live pids still counts when it exits 1 for one that is gone', () => {
    expect(sampleCpu([501, 502], { platform: 'darwin', run: fakePs('  501  1.5\n', 1) }).get(501)).toBe(1.5);
  });
  it('on macOS: a ps that fails or throws leaves every cpu unknown', () => {
    expect(sampleCpu([501], { platform: 'darwin', run: () => { throw new Error('x'); } }).get(501)).toBeNull();
    expect(sampleCpu([501], { platform: 'darwin', run: fakePs('', 1) }).get(501)).toBeNull();
  });
  it('on any other platform every cpu is unknown', () => {
    expect(sampleCpu([1, 2], { platform: 'win32' }).get(1)).toBeNull();
    expect(sampleCpu([1, 2], { platform: 'freebsd' }).get(2)).toBeNull();
  });
});

describe('probeContention', () => {
  it('TESTGUARD_CONTENTION=off detects nothing and samples nothing; any other value looks', () => {
    const opts = { platform: 'darwin', run: fakePs('  2000 1 S node /x/node_modules/.bin/vitest run\n'), self: 1000, alive: () => true, sample: () => new Map([[2000, 90]]) };
    expect(probeContention(opts, { TESTGUARD_CONTENTION: 'off' })).toEqual({ detected: false, busy: false, runners: [] });
    const looked = probeContention(opts, { TESTGUARD_CONTENTION: 'on' });
    expect(looked.detected).toBe(true);
    expect(looked.busy).toBe(true);
    expect(probeContention(opts, {}).detected).toBe(true);
  });
});
