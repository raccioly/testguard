/**
 * What kind of failure killed a fault. Pure.
 *
 * A failed test is exactly one of: a timeout, an assertion failure, or an
 * exception. Timeouts never kill. Both of the others do, so the default
 * verdict is unchanged (GATE-SEMANTICS rule 3); the kind is recorded so a
 * policy can ask for more than "the suite went red".
 */

/** Failed tests that count toward a kill: assertion plus exception. Legacy runs carry no `exceptionFailures`. */
export const killingFailures = (run) => (run.assertionFailures ?? 0) + (run.exceptionFailures ?? 0);

/** One run that killed: it failed, and at least one failing test was neither a timeout nor a load failure. */
export const isKillRun = (run) => run.outcome === 'fail' && killingFailures(run) > 0;

/**
 * The kind of a kill, from the N probe runs that produced it.
 *
 *   assertion       every run had at least one assertion-classified failing test
 *   exception-only  no run had one: the suite went red only because the code threw
 *   mixed           some runs had one and some did not (the response was not consistent)
 *
 * `undefined` when there is nothing to classify (no kill runs).
 */
export function killKindOf(probeRuns) {
  const kills = (probeRuns ?? []).filter(isKillRun);
  if (kills.length === 0) return undefined;
  const withAssertion = kills.filter((run) => (run.assertionFailures ?? 0) > 0).length;
  if (withAssertion === kills.length) return 'assertion';
  return withAssertion === 0 ? 'exception-only' : 'mixed';
}

/**
 * Why an `exception-only` kill may not mean a hollow suite: every exception
 * failure in every run is one the runner never classified (a custom
 * `--runner-cmd` whose report carries no `failureDetails`, or a runner that
 * could not report identity). Nothing could be read, so the kill is
 * exception-only by default, not by evidence.
 */
export function killKindReasonOf(probeRuns, killKind) {
  if (killKind !== 'exception-only') return undefined;
  const kills = (probeRuns ?? []).filter(isKillRun);
  return kills.length > 0 && kills.every((run) => (run.kindNotReported ?? 0) > 0 && run.kindNotReported === (run.exceptionFailures ?? 0))
    ? 'kind-not-reported-by-runner' : undefined;
}

/**
 * A run that stopped at its first failing test (bail) and still names no failing
 * test: the runner exited red, and its report holds no failure. vitest does this
 * when tests that run at the same time are still in flight as it stops and
 * writes the report ("some tests are still running when generating the JSON
 * report"). Such a run is neither a kill nor a pass, so three of them beside a
 * kill read as `inconsistent-probe`. Every test running to its end is what
 * names the failure, so the fault is measured again without the stop.
 */
export const hasUnnamedBailedFailure = (probeRuns) => (probeRuns ?? []).some((run) => run.bailed === true && run.outcome === 'fail' && killingFailures(run) === 0);

/**
 * #259: must a kill made on runs that stopped at their first failing test be
 * measured again, every test, before its kind is decided? A bailed run's
 * failures are a subset of what the full run would show, so `assertion` and
 * `mixed` cannot get worse with every test run; only `exception-only` can be
 * an artifact of the stop (an assertion that a later test would have made).
 * True when all N runs are kills, none timed out, at least one ran with bail,
 * and the kind is `exception-only`. The kind is recorded whatever the
 * policy, so the caller asks every time. Also true, once all N runs are in,
 * when a bailed run named no failure (`hasUnnamedBailedFailure`).
 */
export function needsUnbailedRerun(probeRuns, confirmRuns) {
  const runs = probeRuns ?? [];
  if (hasUnnamedBailedFailure(runs)) return runs.length === confirmRuns;
  return runs.length === confirmRuns && runs.length > 0
    && runs.every((run) => isKillRun(run) && !(run.timeouts > 0))
    && runs.some((run) => run.bailed === true)
    && killKindOf(runs) === 'exception-only';
}

/**
 * #259: a recorded kill that cannot be taken from reuse: its kind
 * is `exception-only` and at least one of its probe runs stopped at the first
 * failing test, so it was never measured again with every test. Such a
 * record is measured again instead of carried forward.
 */
export const isBailedWeakKill = (record) => record?.verdict === 'killed' && record.detail?.killKind === 'exception-only'
  && (record.detail?.probeRuns ?? []).some((run) => run.bailed === true);
