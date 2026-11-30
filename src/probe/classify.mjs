import { isKillRun, killKindOf } from './kill-kind.mjs';

/**
 * A compiler's own diagnostic, by its structure rather than its wording: javac
 * and kotlinc name the `.java`/`.kt` file and line they refused (Maven
 * `File.java:[6,33]`, Gradle `File.java:6: error:`), and TypeScript names its
 * code (`TS1109`, `error TS1005`). Seen on a real Maven 3.10, Gradle 9 and
 * Angular 22 build (#329).
 */
const COMPILER_DIAGNOSTIC = /\.(?:java|kt):\[?\d+|\bTS\d{4,5}\b/;

/**
 * The verdict function. Pure: everything it needs is passed in, so every
 * branch is unit-testable without a runner.
 *
 * Order matters. Each check short-circuits the ones below it, and the order
 * IS GATE-SEMANTICS.md's "The checks run in a fixed order": nothing to run →
 * nocover (before an invalid anchor: the worse finding, #265); nothing to
 * apply → unverifiable; the type check; defenders not green → flaky-defender;
 * then, and only then, does the fault's own result count.
 *
 * `subjectReached` is the negative control's answer and is consulted at one
 * point only: a would-be `survived`. It is never asked about a kill — a kill
 * already proves the defenders reached the code — and `undefined` (the control
 * was not run) never changes a verdict.
 *
 * `typecheck` is the type check's outcome for this fault, when one was asked
 * for and applied: it is passed in, never run here. A replacement the
 * project's own compiler refuses is `fault-invalid` — a property of the fault,
 * decided before any test ran, so it ranks above the defenders' baseline.
 * `{ status: 'clean' | 'not-applicable' }` and `undefined` change nothing.
 */
export function classify({ defenders, anchor, baselineRuns, probeRuns, confirmRuns, subjectReached, typecheck }) {
  if (defenders.length === 0) return { verdict: 'nocover' };
  if (anchor && anchor.status !== 'ok') return { verdict: 'unverifiable', reason: anchor.status };
  if (typecheck?.status === 'diagnostics') return { verdict: 'fault-invalid', reason: 'replacement-does-not-typecheck' };
  if (typecheck?.status === 'timeout') return { verdict: 'timeout', reason: 'typecheck-timed-out' };
  if (baselineRuns.length === 0 || baselineRuns.some((r) => r.outcome !== 'pass')) {
    return { verdict: 'flaky-defender', reason: 'defenders-not-green' };
  }
  const loadError = probeRuns.find((r) => r.outcome === 'error');
  if (loadError) {
    // esbuild/vitest wording: "Transform failed with 1 error", `Expected ")" but found ";"`, "Unexpected token"
    const parseError = /syntax|parse|transform failed|expected .+ but found|unexpected token/i.test(loadError.loadMessage ?? '') || COMPILER_DIAGNOSTIC.test(loadError.loadMessage ?? '');
    return { verdict: 'fault-invalid', reason: parseError ? 'replacement-does-not-compile' : 'suite-failed-to-load' };
  }
  if (probeRuns.some((r) => r.outcome === 'timeout' || r.timeouts > 0)) return { verdict: 'timeout', reason: 'test-timed-out' };

  const killedRuns = probeRuns.filter(isKillRun);
  const passedRuns = probeRuns.filter((r) => r.outcome === 'pass');
  if (probeRuns.length === confirmRuns && killedRuns.length === confirmRuns) return { verdict: 'killed', killKind: killKindOf(probeRuns) };
  if (probeRuns.length === confirmRuns && passedRuns.length === confirmRuns) {
    // The negative control. A green baseline proves the defenders can PASS; it
    // says nothing about whether they can fail because of THIS file. If the
    // subject was replaced with something that cannot compile and the
    // defenders still went green, they never execute it — and then `survived`
    // is a statement about their reach, not their assertions, and reads as a
    // devastating audit finding while being entirely false.
    // `undefined` means the control was not run, which is not evidence either
    // way and leaves the verdict alone.
    if (subjectReached === false) return { verdict: 'unverifiable', reason: 'subject-not-executed' };
    return { verdict: 'survived' };
  }
  // Some runs killed, some passed: the defenders' response to this fault is
  // nondeterministic. Reporting it as killed would be the optimistic bias
  // the research warned about; reporting survived would be a lie the other way.
  return { verdict: 'flaky-defender', reason: 'inconsistent-probe' };
}

/** Decide whether another probe run is worth doing, or the verdict is already forced. */
export function shouldStopEarly(probeRuns) {
  const last = probeRuns[probeRuns.length - 1];
  return last.outcome === 'error' || last.outcome === 'timeout' || last.timeouts > 0;
}
