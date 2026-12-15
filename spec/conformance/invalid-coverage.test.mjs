import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validate, KINDS } from '../lib/validate.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

// Invalid fixtures whose spec kind was removed in 0.27.0 (`replay`); they stay deleted.
const REMOVED_INVALID_FIXTURES = new Set([
  'replay.blind-with-a-failing-run.json',
  'replay.duplicate-patch-id.json',
  'replay.nocover-when-no-test-file-remained.json',
]);

// The error path each restored fixture must report, for fixtures whose filename names the rule.
const EXPECTED_PATH_PREFIX = {
  'evidence.killed-on-red-baseline.json': '/records/1/detail/baselineRuns',
  'evidence.negative-control-reached-on-a-kill.json': '/records/0/detail/negativeControl',
  'evidence.negative-control-not-reached-but-survived.json': '/records/0/detail/negativeControl',
  'evidence.killkind-on-a-survivor.json': '/records/3/detail/killKind',
  'evidence.ignored-dirty-on-snapshot.json': '/run/repo/ignoredDirty',
  'evidence.restore-skipped-in-place.json': '/records/0/detail/restoreSkipped',
  'evidence.escalation-skipped-and-escalated.json': '/records/0/detail/escalationSkipped',
  'evidence.escalation-skipped-on-a-kill.json': '/records/1/detail/escalationSkipped',
  'evidence.write-boundary-install-changed-recorded.json': '/run/writeBoundary/installUnchanged',
  'evidence.write-boundary-scratch-dir-is-a-path.json': '/run/writeBoundary/scratchDir',
  'evidence.fault-workers-runner-fan-out.json': '/run/faultWorkers',
  'evidence.single-run-without-provisional.json': '/run/provisional',
  'evidence.provisional-flag-on-confirmed-run.json': '/run/provisional',
  'evidence.target-not-imported-but-killed.json': '/records/0/detail/targetNotImported',
  'evidence.probe-error-without-message.json': '/records/1/detail/message',
  'evidence.unverifiable-without-reason.json': '/records/2/detail/reason',
  'evidence.unknown-verdict.json': '/records/1/verdict',
  'evidence.rank-extra-property.json': '/records/0/rank',
  'evidence.undeclared-killers-without-reason.json': '/records/0/detail/undeclaredKillers',
  'evidence.typecheck-hash-not-sha256.json': '/run/typecheck/commandHash',
  'evidence.typecheck-reason-without-diagnostics.json': '/records/1/detail/reason',
  'evidence.byrunner-file-not-resolved.json': '/records/1/defenders/byRunner/playwright',
  'evidence.discovered-defender-mocks-subject.json': '/records/1/defenders/mocking',
  'evidence.attribute-signal-not-a-defender.json': '/records/0/defenders/signals',
  'evidence.attribute-signal-without-attributes.json': '/records/0/defenders/signals',
  'evidence.contention-without-runners.json': '/run/contention/runners',
  'evidence.resource-accounting.json': '/run/measurements',
  'evidence.assertion-policy-state-contradicts-list.json': '/assertionPolicy/state',
  'evidence.external-claims-names-its-path.json': '/run/claimsSource',
  'claims.parent-traversal.json': '/claims/0/faults/0/file',
  'claims.absolute-path.json': '/claims/0/faults/0/file',
  'claims.missing-provenance.json': '/claims/0/faults/0',
  'claims.fault-injection-without-a-substitution.json': '/claims/0/faults/0',
  'claims.method-detail-on-a-specified-method.json': '/claims/0/faults/0/methodDetail',
  'config.absolute-path.json': '/python',
  'config.typecheck-false.json': '/typecheck',
  'config.unknown-key.json': '/',
  'error.refusal-exits-three.json': '/error/exitCode',
  'gate.ignore-cover-without-pattern.json': '/covered/0/pattern',
  'gate.unsupported-language-without-language.json': '/excluded/0/language',
  'ignore.missing-reason.json': '/entries/0',
  'ignore.short-reason.json': '/entries/0/reason',
  'baseline.zero-count.json': `/fingerprints/${'a'.repeat(64)}`,
  'brief.unknown-verdict-key.json': '/summary/byVerdict',
  'status.claim-proven-over-a-survivor.json': '/run/claims/0/result',
  'status.claim-proven-over-zero-faults.json': '/run/claims/1/result',
  'status.claim-unexplained-fault.json': '/run/claims/0/reasons',
  'status.clean-with-new-findings.json': '/state',
  'status.invalid-anchor-hidden.json': '/state',
  'status.unclaimed-hidden-behind-unproven.json': '/state',
  'status.empty-selection-finds-something.json': '/run/exitCode',
  'status.explain-determined-exits-one.json': '/run/exitCode',
  'status.undetermined-change-exits-zero.json': '/run/exitCode',
  'status.undetermined-change-selected-zero.json': '/run/scope/selectedCount',
  'status.changed-selected-count-disagrees.json': '/run/scope/selectedCount',
  'status.scoped-state-is-a-whole-file-state.json': '/run/scope/state',
  'status.scoped-state-without-next.json': '/run/scope',
  'status.probed-claim-not-matched-by-the-change.json': '/run/scope/probedClaims',
  'status.surface-counts-disagree.json': '/surface',
  'status.unsupported-total-disagrees.json': '/surface/unsupportedModules/total',
  'status.baseline-and-run.json': '/baseline',
  'status.baseline-frozen-and-restamped.json': '/baseline',
  'status.config-file-not-the-constant.json': '/config/file',
  'status.config-key-not-a-config-key.json': '/config/keys/0',
  'status.claim-without-file.json': '/next/file',
  'status.write-test-without-target.json': '/next/target',
  'status.resource-accounting.json': '/cost/measurements',
  'status.external-claims-names-its-path.json': '/claimsSource',
};

// Read from disk, never from a git ref: a test that diffs against
// origin/main passes on a release branch and fails on main once it merges.
function loadInvalidFixtures() {
  const dir = join(HERE, 'invalid');
  return readdirSync(dir).filter((f) => f.endsWith('.json')).sort()
    .map((name) => ({ name, doc: JSON.parse(readFileSync(join(dir, name), 'utf8')) }));
}

describe('every invalid/*.json fixture is rejected for its own reason, not only a duplicate record', () => {
  const fixtures = loadInvalidFixtures();

  it('keeps the negatives restored in 0.27.0 on disk (the removed replay kind excepted)', () => {
    const names = new Set(fixtures.map((f) => f.name));
    for (const name of Object.keys(EXPECTED_PATH_PREFIX)) expect(names.has(name), name).toBe(true);
    for (const name of REMOVED_INVALID_FIXTURES) expect(names.has(name), name).toBe(false);
    expect(fixtures.length).toBeGreaterThanOrEqual(180);
  });

  it('rejects each one with a specific error at the path its filename names', () => {
    for (const f of fixtures) {
      const kind = KINDS.find((k) => f.name.startsWith(`${k}.`));
      expect(kind, `unrecognized fixture kind for ${f.name}`).toBeTruthy();

      const res = validate(kind, f.doc);
      expect(res.ok, `${f.name} must be rejected`).toBe(false);
      const specific = res.errors.filter((e) => !/duplicate record/.test(e.message));
      expect(specific.length, `${f.name} only failed on duplicate records: ${JSON.stringify(res.errors)}`).toBeGreaterThan(0);

      const expectedPath = EXPECTED_PATH_PREFIX[f.name];
      if (expectedPath) {
        expect(specific.map((e) => e.path), f.name).toContain(expectedPath);
      }
    }
  });
});
