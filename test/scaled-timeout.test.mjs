// @req FR-08
// A test timeout for process-spawning work scales with how slow the machine is now, within a floor and a cap.
import { describe, it, expect } from 'vitest';
import { scaleFromSamples, REFERENCE_SPAWN_MS, MAX_SCALE } from './helpers/scaled-timeout.mjs';

describe('scaleFromSamples', () => {
  it('is 1 on an idle machine and never below 1', () => {
    expect(scaleFromSamples([REFERENCE_SPAWN_MS, REFERENCE_SPAWN_MS, REFERENCE_SPAWN_MS])).toBe(1);
    expect(scaleFromSamples([1, 2, 3])).toBe(1);
  });

  it('grows with the median spawn cost, so one slow sample does not move it', () => {
    expect(scaleFromSamples([15, 150, 15, 15, 15])).toBe(1);
    expect(scaleFromSamples([150, 150, 150, 15, 15])).toBe(10);
  });

  it('is capped, so a stuck machine still fails a hung test', () => {
    expect(scaleFromSamples([1e6, 1e6, 1e6])).toBe(MAX_SCALE);
  });

  it('is 1 with no samples', () => {
    expect(scaleFromSamples([])).toBe(1);
  });
});
