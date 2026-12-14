import { availableParallelism } from 'node:os';
import { defineConfig, configDefaults } from 'vitest/config';
import CostSequencer from './test/helpers/cost-sequencer.mjs';

export default defineConfig({
  test: {
    // Acceptance tests launch nested runners; reserve CPU for the developer.
    // CI's runners have 4 vCPUs and nobody to reserve them for. Measured on a
    // 2-worker run, the suite keeps about 1.85 cores busy (user+system CPU over
    // wall time, locally and consistent with CI's per-file seconds adding up to
    // twice the wall time): half the runner sat idle while the budget ran out.
    // Three workers use the idle cores and leave one for the nested runners'
    // bursts and the OS; four would put a nested vitest/tsc/playwright on every
    // core and invite the timing-sensitive acceptance tests (command-budget
    // caps, the fan-out hold) to measure the load instead of the code.
    maxWorkers: process.env.CI ? 3 : Math.min(2, Math.max(1, availableParallelism() - 1)),
    // fixtures/ contains a deliberately flaky suite; it is driven by the
    // tool's own tests, never collected directly. Agent-managed worktrees are
    // separate checkouts too: collecting them makes this tree's result depend
    // on unrelated, potentially unfinished work.
    // `--shard=i/n` takes the i-th cost-packed shard, not vitest's path-hash slice (test/helpers/shard-plan.mjs).
    sequence: { sequencer: CostSequencer },
    exclude: [...configDefaults.exclude, 'fixtures/**', 'corpus/**', '.claude/**'],
    // The suite is already parallel (maxWorkers above), and dozens of its
    // tests run whole probes. Under the CLI's default `--fault-workers auto`
    // each of those would fan out across more scratch trees on top, measuring
    // the oversubscribed machine instead of the code. Tests that are about
    // the fan-out or the default pass their own width, or delete this (#270).
    env: { TESTGUARD_FAULT_WORKERS: '1', TESTGUARD_CONTENTION: 'off' },
    // TESTGUARD_CONTENTION=off: a probe the suite runs sits next to the suite's
    // own workers, and measuring each one costs a sample window per probe.
    // Tests about contention inject their process table, or delete this (#301).
    // Every temp directory the suite creates lives under one per-run directory
    // that is removed when the run ends, and a crashed run's is removed by the
    // next (#311). See test/helpers/run-temp.mjs.
    globalSetup: process.env.TESTGUARD_WARM_CHILD === '1' ? [] : ['./test/helpers/run-temp.mjs'],
    // And each test file gets its own directory inside it, so status, `clean` and the orphan sweep never see another file's entries.
    setupFiles: ['./test/helpers/file-temp.mjs'],
  },
});
