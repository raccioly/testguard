import { spawnSync } from 'node:child_process';

/** What one `git --version` costs on an idle machine, in ms. The unit the machine's current cost is compared with. */
export const REFERENCE_SPAWN_MS = 15;
/** A machine never gets less than the written timeout, and never more than this many times it. */
export const MAX_SCALE = 20;

/**
 * How many times slower than idle the machine is right now, from the cost of small process spawns: the median
 * of the samples over the reference, at least 1 and at most MAX_SCALE. Pure, so the rule is testable without
 * a loaded machine.
 */
export function scaleFromSamples(samples, reference = REFERENCE_SPAWN_MS) {
  if (!samples.length) return 1;
  const sorted = [...samples].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  return Math.min(MAX_SCALE, Math.max(1, median / reference));
}

/** The machine's current cost of spawning a process, as a scale (>= 1). Measured once per test file. */
export function measureScale(count = 5) {
  const samples = [];
  for (let i = 0; i < count; i += 1) {
    const start = performance.now();
    spawnSync('git', ['--version'], { stdio: 'ignore' });
    samples.push(performance.now() - start);
  }
  return scaleFromSamples(samples);
}

const scale = measureScale();

/**
 * A test timeout for work that is dominated by spawning processes: the written bound on an idle machine,
 * stretched by how much slower than idle the machine is now. A test on a loaded machine used to fail at a
 * fixed 5 s while doing the same work (the cost is relative, not absolute); this bounds it relatively.
 */
export const scaledTimeout = (baseMs) => Math.ceil(baseMs * scale);
