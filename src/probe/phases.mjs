import { performance } from 'node:perf_hooks';

/**
 * The pre-flight and orchestration phases of a probe, in the order a command meets them (#283). What each one
 * costs on a large repository is the first thing to read when a run is slow before any test has run, so a
 * command can see them under `--verbose`. They are timings of the run, not findings about the project: nothing
 * here reaches the evidence document.
 *
 *  - dirty-status       `git status` and the parse of its records
 *  - runner-discovery   selecting the runner and listing what each configured runner would collect
 *  - defender-resolution  turning declared globs and discovered imports into defender files
 *  - scratch-tree       the first scratch worktree
 *  - extra-tree         every further scratch worktree of a fan-out or a serial re-measure
 *  - first-runner       how long the first test-runner invocation took
 *  - to-first-runner    from the start of the command to the moment that first invocation began: the wait before any test runs
 */
export const PHASES = Object.freeze(['dirty-status', 'runner-discovery', 'defender-resolution', 'scratch-tree', 'extra-tree', 'first-runner', 'to-first-runner']);

/**
 * A stopwatch per phase. `onPhase({ phase, ms })` is called once per timed span, so a phase that happens many
 * times (one extra tree per worker) reports each span; `totals()` is their sum and count. Spans that overlap
 * under a fan-out are summed, which is the work done, not the time waited.
 */
export function createPhases(onPhase = () => {}, now = () => performance.now()) {
  const sums = new Map();
  const note = (phase, ms) => {
    const row = sums.get(phase) ?? { ms: 0, count: 0 };
    sums.set(phase, { ms: row.ms + ms, count: row.count + 1 });
    onPhase({ phase, ms });
  };
  /** Run `fn` (sync or async) and attribute its duration to `phase`, whether it returns or throws. */
  const time = (phase, fn) => {
    const start = now();
    let result;
    try {
      result = fn();
    } catch (error) {
      note(phase, now() - start);
      throw error;
    }
    if (result && typeof result.then === 'function') return result.finally(() => note(phase, now() - start));
    note(phase, now() - start);
    return result;
  };
  return { time, mark: note, totals: () => new Map(sums) };
}

/** The summary `--verbose` prints, one line per phase that happened. Seconds with one decimal; the count only when above one. */
export function renderPhases(totals) {
  const lines = [];
  for (const phase of PHASES) {
    const row = totals.get(phase);
    if (row) lines.push(`  ${phase.padEnd(19)} ${(row.ms / 1000).toFixed(1)}s${row.count > 1 ? ` (${row.count}x)` : ''}`);
  }
  return lines.length ? `phases:\n${lines.join('\n')}` : '';
}

/** What the command hands to `probe` as `onPhase`, and what it prints afterwards. */
export function phaseLog() {
  const sums = new Map();
  return {
    onPhase: ({ phase, ms }) => {
      const row = sums.get(phase) ?? { ms: 0, count: 0 };
      sums.set(phase, { ms: row.ms + ms, count: row.count + 1 });
    },
    render: () => renderPhases(sums),
  };
}
