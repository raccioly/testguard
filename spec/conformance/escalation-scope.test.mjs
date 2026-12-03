// #261: escalation runs the tests that can reach the fault. The evidence says
// how many it ran and skipped (`detail.escalationScope`), why it ran the whole
// suite when it could not tell (`fallback`), that no other test could run the
// file (`escalationSkipped: no-test-reaches-target`), and when the run asked
// for the whole suite instead (`run.escalationScope`).
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { validate } from '../lib/validate.mjs';
const load = (dir, name) => JSON.parse(readFileSync(new URL(`./${dir}/${name}.json`, import.meta.url), 'utf8'));
const paths = (doc) => validate('evidence', doc).errors.map((e) => e.path);

describe('escalation scope: evidence', () => {
  it('a survivor escalated over the tests that can reach it conforms', () => {
    expect(validate('evidence', load('examples', 'evidence-escalation-scope')).errors).toEqual([]);
  });
  it('a survivor no other test can run conforms, with no escalation runs', () => {
    const doc = load('examples', 'evidence-escalation-no-test-reaches');
    expect(doc.records[0].detail.escalated).toBeUndefined();
    expect(validate('evidence', doc).errors).toEqual([]);
  });
  it('a run that asked for the whole suite conforms, and records no scope', () => {
    expect(validate('evidence', load('examples', 'evidence-escalation-whole-suite')).errors).toEqual([]);
  });
  it('only a survivor carries a scope', () => {
    expect(paths(load('invalid', 'evidence.escalation-scope-on-a-kill'))).toEqual(['/records/1/detail/escalationScope']);
  });
  it('a whole-suite run records no scope', () => {
    expect(paths(load('invalid', 'evidence.escalation-scope-under-whole-suite-run'))).toEqual(['/records/0/detail/escalationScope']);
  });
  it('a fallback to the whole suite skips nothing', () => {
    expect(paths(load('invalid', 'evidence.escalation-scope-fallback-skips-tests'))).toEqual(['/records/0/detail/escalationScope/skipped']);
  });
  it('a scope describes an escalation that ran, or a skip because no test reaches the target', () => {
    expect(paths(load('invalid', 'evidence.escalation-scope-without-escalation'))).toEqual(['/records/0/detail/escalationScope']);
  });
  it('an escalation that ran includes at least one test beyond the defenders', () => {
    expect(paths(load('invalid', 'evidence.escalation-ran-no-tests'))).toEqual(['/records/0/detail/escalationScope']);
  });
  it('no-test-reaches-target needs a scope, and a scope of no tests', () => {
    expect(paths(load('invalid', 'evidence.no-test-reaches-target-without-scope'))).toEqual(['/records/0/detail/escalationSkipped']);
    expect(paths(load('invalid', 'evidence.no-test-reaches-target-with-tests-run'))).toEqual(['/records/0/detail/escalationScope']);
  });
  it('the fallback reason and the run value are closed sets', () => {
    expect(validate('evidence', load('invalid', 'evidence.escalation-scope-unknown-fallback')).ok).toBe(false);
    expect(validate('evidence', load('invalid', 'evidence.whole-suite-scope-false')).ok).toBe(false);
  });
});
