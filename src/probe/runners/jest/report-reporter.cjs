'use strict';
// Injected into a jest probe run that stops at its first failing test
// (`--bail`, #259) in place of `--json --outputFile`. Jest exits as soon as the
// bail fires and never writes `--outputFile`, but it does give the reporters
// the aggregated results first. This reporter writes them where the report is
// expected (TESTGUARD_JEST_REPORT), in the shape `jest --json` writes
// (@jest/test-result's formatTestResults), so the same parser reads both.
//
// It is loaded inside the PROJECT's jest, so it requires nothing but node:fs.
// The suites the bail stopped before are absent, as jest leaves them; nothing
// is invented for them.
const { writeFileSync } = require('node:fs');

const assertion = (a) => ({
  ancestorTitles: a.ancestorTitles,
  duration: a.duration,
  failureDetails: a.failureDetails,
  failureMessages: a.failureMessages,
  fullName: a.fullName,
  status: a.status,
  title: a.title,
});

/** One suite, as formatTestResult words it: an exec error and a pending test both make the suite `failed`. */
function suite(r) {
  const assertionResults = (r.testResults ?? []).map(assertion);
  if (r.testExecError) return { assertionResults, message: r.failureMessage ?? r.testExecError.message ?? '', name: r.testFilePath, status: 'failed' };
  if (r.skipped) return { assertionResults, message: '', name: r.testFilePath, status: 'skipped' };
  return { assertionResults, message: r.failureMessage ?? '', name: r.testFilePath, status: (r.numPendingTests ?? 0) === 0 && (r.numFailingTests ?? 0) === 0 ? 'passed' : 'failed' };
}

class TestGuardJestReport {
  onRunComplete(contexts, results) {
    const out = process.env.TESTGUARD_JEST_REPORT;
    if (!out) return;
    writeFileSync(out, JSON.stringify({
      numTotalTests: results.numTotalTests,
      numPassedTests: results.numPassedTests,
      numFailedTests: results.numFailedTests,
      numPendingTests: results.numPendingTests,
      numRuntimeErrorTestSuites: results.numRuntimeErrorTestSuites,
      // Jest sets `success` only after the reporters ran (and never on a bail), so it is derived here
      // the way jest derives it: no failed test, no suite that failed to run, no snapshot failure.
      success: results.numFailedTests === 0 && results.numRuntimeErrorTestSuites === 0 && !results.snapshot?.failure,
      testResults: (results.testResults ?? []).map(suite),
    }));
  }
}

module.exports = TestGuardJestReport;
