// @req FR-10
// #260: the pure rules for which vitest runs a long-lived process may serve.
import { describe, expect, it } from 'vitest';
import { isVitestConfigFile, processOf, warmApplies, warmRunAllowed, warmSupportedVersion } from '../src/probe/warm-policy.mjs';

describe('where --warm-runner applies', () => {
  const base = { requested: 'auto', runnerName: 'vitest', version: '5.1.2', source: 'project' };
  it('vitest 3 and later, from the project, auto or explicitly asked for, with no command', () => {
    expect(warmApplies(base)).toBe(true);
    expect(warmApplies({ ...base, requested: true })).toBe(true);
    expect(warmApplies({ ...base, version: '3.0.0' })).toBe(true);
  });
  it('never when disabled', () => {
    expect(warmApplies({ ...base, requested: false })).toBe(false);
    expect(warmApplies({ ...base, requested: undefined })).toBe(false);
  });
  it('never under a custom command', () => {
    expect(warmApplies({ ...base, commandTemplate: ['npm', 'test'] })).toBe(false);
  });
  it('never for a vitest before 3 or a version nobody knows', () => {
    expect(warmApplies({ ...base, version: '2.1.9' })).toBe(false);
    expect(warmApplies({ ...base, version: undefined })).toBe(false);
    expect(warmApplies({ ...base, version: 'next' })).toBe(false);
    expect(warmSupportedVersion('3.2.7')).toBe(true);
    expect(warmSupportedVersion('2.9.9')).toBe(false);
  });
  it('never for another runner, or for a vitest that is not the project\'s own', () => {
    expect(warmApplies({ ...base, runnerName: 'jest' })).toBe(false);
    expect(warmApplies({ ...base, source: 'path' })).toBe(false);
    expect(warmApplies({ ...base, source: undefined })).toBe(false);
  });
});

describe('which run of a measurement may be served warm', () => {
  it('the first run of a measurement in a tree is never warm', () => {
    for (const kind of ['baseline', 'probe', 'escalation']) expect(warmRunAllowed({ kind, ranHere: 0, earlier: [] })).toBe(false);
    // Moving to a second tree (solo confirmation, ranHere 0) also starts fresh even after failures elsewhere.
    expect(warmRunAllowed({ kind: 'probe', ranHere: 0, earlier: ['fail', 'fail'] })).toBe(false);
  });
  it('a baseline stays warm only while earlier runs all passed', () => {
    expect(warmRunAllowed({ kind: 'baseline', ranHere: 1, earlier: ['pass'] })).toBe(true);
    expect(warmRunAllowed({ kind: 'baseline', ranHere: 2, earlier: ['pass', 'pass'] })).toBe(true);
    expect(warmRunAllowed({ kind: 'baseline', ranHere: 1, earlier: ['fail'] })).toBe(false);
    expect(warmRunAllowed({ kind: 'baseline', ranHere: 1, earlier: ['error'] })).toBe(false);
  });
  it('a probe run is warm only after earlier runs that all failed: a survivor moves to fresh processes', () => {
    expect(warmRunAllowed({ kind: 'probe', ranHere: 1, earlier: ['fail'] })).toBe(true);
    expect(warmRunAllowed({ kind: 'probe', ranHere: 2, earlier: ['fail', 'fail'] })).toBe(true);
    expect(warmRunAllowed({ kind: 'probe', ranHere: 1, earlier: ['pass'] })).toBe(false);
    expect(warmRunAllowed({ kind: 'probe', ranHere: 2, earlier: ['fail', 'pass'] })).toBe(false);
    expect(warmRunAllowed({ kind: 'probe', ranHere: 1, earlier: ['error'] })).toBe(false);
    expect(warmRunAllowed({ kind: 'probe', ranHere: 1, earlier: ['timeout'] })).toBe(false);
  });
  it('an escalation run follows the same rule as a probe run', () => {
    expect(warmRunAllowed({ kind: 'escalation', ranHere: 1, earlier: ['fail'] })).toBe(true);
    expect(warmRunAllowed({ kind: 'escalation', ranHere: 1, earlier: ['pass'] })).toBe(false);
  });
  it('anything else (the negative control, negative ranHere, an unknown kind) is never warm', () => {
    expect(warmRunAllowed({ kind: 'control', ranHere: 3, earlier: ['fail', 'fail', 'fail'] })).toBe(false);
    expect(warmRunAllowed({ kind: 'probe', ranHere: -1, earlier: [] })).toBe(false);
    expect(warmRunAllowed()).toBe(false);
  });
});

describe('a fault in the configuration', () => {
  it('names the vitest and vite configuration and workspace files', () => {
    for (const file of ['vitest.config.ts', 'vite.config.mjs', 'vitest.workspace.json', 'packages/app/vitest.config.js', 'vitest.unit.config.ts', 'vitest.workspace.mts']) expect(isVitestConfigFile(file)).toBe(true);
  });
  it('and nothing else', () => {
    for (const file of ['src/vitest-helper.ts', 'src/config.ts', 'test/setup.ts', 'vitest.setup.ts', 'package.json']) expect(isVitestConfigFile(file)).toBe(false);
  });
});

describe('which process served a run made of parts', () => {
  it('warm when any part was, else fresh', () => {
    expect(processOf([{ warm: true }])).toBe('warm');
    expect(processOf([{}, { warm: true }])).toBe('warm');
    expect(processOf([{}, {}])).toBe('fresh');
    expect(processOf([])).toBe('fresh');
  });
});
