import { join, sep } from 'node:path';
import { hashFile, sha256 } from '../util/hash.mjs';
import { fingerprint } from '../../spec/lib/fingerprint.mjs';
import { persistenceSignalsFor } from '../supply/persistence.mjs';
import { applyContent, applyFault } from './inject.mjs';
import { PreconditionError } from './worktree.mjs';
import { classify, shouldStopEarly } from './classify.mjs';
import { unsupportedDiscovery } from './discover.mjs';
import { foreignServerNote } from './runners/playwright.mjs';
import { blastRadius, rank } from './rank.mjs';
import { classifyIndependence } from './independence.mjs';
import { killKindReasonOf, needsUnbailedRerun } from './kill-kind.mjs';
import { warmRunAllowed } from './warm-policy.mjs';
import { computeEscalationScope } from './escalation-scope.mjs';
import { escalationPlan, escalationStart, foldEscalationRun, escalationResult, killersFromRuns, subjectOf, defenderSelection } from './attribution.mjs';
import { aloneDisagrees, deferLastRun, mustConfirmAlone, singleFlight } from './fan-out.mjs';

function isInside(root, child) {
  return child === root || child.startsWith(root.endsWith(sep) ? root : root + sep);
}

export function errorRecord({ claim, fault, defenders, discovered, byRunner, mocking = [], signals = [], error, inputs }) {
  const message = String(error?.message ?? error).split('\n')[0].slice(0, 1024);
  return {
    fingerprint: fingerprint({ claimId: claim.id, subjectId: fault.id, file: fault.file, verdict: 'unverifiable' }),
    claim: { id: claim.id, statement: claim.statement, severity: claim.severity, source: claim.source, producedBy: claim.producedBy },
    subject: subjectOf(fault, sha256),
    verdict: 'unverifiable',
    detail: { baselineRuns: [], probeRuns: [], reason: 'probe-error', message },
    defenders: { ...defenderSelection(claim, fault), resolved: defenders, nocover: defenders.length === 0, ...(discovered ? { discovered: true } : {}), ...(byRunner ? { byRunner } : {}), ...(mocking.length ? { mocking } : {}), ...(signals.length ? { signals } : {}) },
    inputs,
  };
}

export function discoveryIndeterminateRecord({ claim, fault, defenders, discovered, byRunner, mocking = [], signals = [], inputs, indeterminate, unreadableConfigs = [] }) {
  const first = indeterminate[0];
  const named = unreadableConfigs.length ? `; unreadable config: ${unreadableConfigs.slice(0, 5).join(', ')}` : '';
  const message = `${`${indeterminate.length} candidate test file${indeterminate.length === 1 ? '' : 's'} could not be resolved safely; first: ${first.file} (${first.reason ?? 'unknown'})`.slice(0, 1024 - named.length)}${named}`;
  return {
    fingerprint: fingerprint({ claimId: claim.id, subjectId: fault.id, file: fault.file, verdict: 'unverifiable' }),
    claim: { id: claim.id, statement: claim.statement, severity: claim.severity, source: claim.source, producedBy: claim.producedBy },
    subject: subjectOf(fault, sha256),
    verdict: 'unverifiable',
    detail: { baselineRuns: [], probeRuns: [], reason: 'defender-discovery-indeterminate', message },
    defenders: { ...defenderSelection(claim, fault), resolved: defenders, nocover: false, ...(discovered ? { discovered: true } : {}), ...(byRunner ? { byRunner } : {}), ...(mocking.length ? { mocking } : {}), ...(signals.length ? { signals } : {}) },
    inputs,
  };
}

export function checkProvenance({ claim, fault, provenance, isoReal, detail, onWarn }) {
  if (!provenance || !(fault.file in provenance)) return;
  const loaded = provenance[fault.file];
  if (loaded === null) {
    detail.targetNotImported = true;
    onWarn(`${claim.id}/${fault.id}: the defenders never imported ${fault.file}, so nothing they do could detect a fault in it. Whatever the runs show is a statement about the defenders' reach, not about their assertions.`);
    return;
  }
  if (isoReal && !isInside(isoReal, loaded)) {
    throw new PreconditionError(
      `${fault.file}: the fault was applied to ${join(isoReal, fault.file)}, but the interpreter imported ${loaded} instead. ` +
      'Python loaded a different copy of this module, so nothing TestGuard changes can ever run and every claim would be reported as SURVIVED however good the tests are. ' +
      'The usual cause is an install that registers an import hook ahead of sys.path — a strict editable install (`pip install -e . --config-settings editable_mode=strict`, and some build backends by default) — or a plain install that left a copy in site-packages. ' +
      'Either reinstall the project against the tree being probed, or run with --in-place so the tree the install points at is the tree that is faulted.',
      'module-shadowed',
    );
  }
}

export async function negativeControl({ file, defenders, iso, runDefenders, fatalEditFor, cache, stage, bypassCache = false }) {
  const runControl = async () => {
    const content = fatalEditFor(file);
    if (content == null) return undefined;
    const control = applyContent(iso.projectDir, file, content, { inPlace: iso.mode === 'in-place' });
    let run;
    try {
      stage('negative-control', 1, 1);
      ({ run } = await runDefenders(defenders, [file]));
    } finally {
      control.restore();
    }
    if (run.outcome === 'timeout') return undefined;
    return run.outcome !== 'pass';
  };
  if (bypassCache) return runControl();
  return singleFlight(cache, `${file}\n${defenders.join('\n')}`, runControl);
}

export function finalizeFault(state, tree, { detail, rawProbeRuns, subjectReached }) {
  const { claim, fault, defenders, discovered, confirmRuns, byRunner, mocking = [], signals = [], historyRef, historyDir, anchor, targetExists, inputs, subject, typecheck } = state;
  const { iso, toRepoPath } = tree;
  const { verdict, reason, killKind } = classify({ defenders, anchor, baselineRuns: detail.baselineRuns, probeRuns: rawProbeRuns, confirmRuns, subjectReached, typecheck });
  if (reason && !detail.reason) detail.reason = reason;
  if (verdict === 'nocover' && discovered) {
    const unsupported = unsupportedDiscovery(fault.file);
    if (unsupported) Object.assign(detail, unsupported);
  }
  if (killKind) detail.killKind = killKind;
  const killKindReason = killKindReasonOf(rawProbeRuns, killKind);
  if (killKindReason) detail.killKindReason = killKindReason;
  if (anchor && anchor.status !== 'ok' && anchor.status !== 'file-missing' && anchor.status !== 'defenders-failed-to-load') detail.anchor = { hits: anchor.hits, expected: anchor.expected };

  const blast = targetExists ? (state.blastFor ?? blastRadius)(iso.projectDir, fault.file) : 0;

  if (verdict === 'killed' && historyRef) {
    const killers = killersFromRuns(rawProbeRuns);
    detail.independence = classifyIndependence({ dir: historyDir, ref: historyRef, targetFile: toRepoPath(fault.file), defenders: (killers.length ? killers : defenders).map(toRepoPath) });
  }

  const allSignals = [...signals, ...persistenceSignalsFor({ verdict, fault, defenders, projectDir: iso.projectDir })];

  return {
    fingerprint: fingerprint({ claimId: claim.id, subjectId: fault.id, file: fault.file, verdict }),
    claim: { id: claim.id, statement: claim.statement, severity: claim.severity, source: claim.source, producedBy: claim.producedBy },
    subject,
    verdict,
    detail,
    defenders: { ...defenderSelection(claim, fault), resolved: defenders, nocover: defenders.length === 0, ...(discovered ? { discovered: true } : {}), ...(byRunner ? { byRunner } : {}), ...(mocking.length ? { mocking } : {}), ...(allSignals.length ? { signals: allSignals } : {}) },
    inputs,
    rank: rank({ severity: claim.severity, sourceKind: claim.source.kind, blast, independence: detail.independence?.class }),
  };
}

export async function measureFault(state, tree, { priorRuns = [], overlap, allAlone = false } = {}) {
  const { claim, fault, defenders, allTests, onWarn = () => {}, confirmRuns, escalate, controlCache, stage, onBailRerun = () => {}, scopeEscalation = false, commandRunner = false } = state;
  const detail = { ...state.detail, baselineRuns: [...state.detail.baselineRuns], probeRuns: [] };
  const rawProbeRuns = [...priorRuns];
  let subjectReached;
  const fanOut = Boolean(overlap) || allAlone;

  if (state.mutate) {
    const { iso, isoReal, runDefenders, fatalEditFor } = tree;
    const mutation = applyFault(iso.projectDir, fault, { inPlace: iso.mode === 'in-place' });
    if (!mutation.applied) throw new Error(`internal: applyFault failed for ${fault.file} (${mutation.anchor?.status ?? 'unknown'})`);
    try {
      const probeRuns = rawProbeRuns;
      let bail = state.bail === true && !priorRuns.some((r) => r.unbailed);
      let warmed = tree.warmOk;
      const written = warmed ? { file: fault.file, sha256: hashFile(join(iso.projectDir, fault.file)) } : undefined;
      for (;;) {
        const first = probeRuns.length;
        for (let i = first; i < confirmRuns; i++) {
          if (overlap && deferLastRun(probeRuns, confirmRuns, overlap.active > 1)) return { deferred: true, runs: probeRuns };
          const alone = overlap?.runStarted();
          stage('probe', i + 1, confirmRuns);
          const warm = warmed && warmRunAllowed({ kind: 'probe', ranHere: i - first, earlier: probeRuns.map((r) => r.outcome) });
          const { run, timeouts, loadMessage, failedTests, provenance, warmFellBack } = await runDefenders(defenders, [fault.file], { bail, ...(warm ? { warm: { target: written } } : {}) });
          if (warmFellBack) warmed = false;
          probeRuns.push({ ...run, ...(allAlone || alone?.() ? { alone: true } : {}), timeouts, loadMessage, failedTests, ...(state.bail === true && !bail ? { unbailed: true } : {}) });
          if (run.outcome === 'timeout' && loadMessage && !detail.message) detail.message = String(loadMessage).slice(0, 1024);
          if (i === first && run.outcome !== 'error') checkProvenance({ claim, fault, provenance, isoReal, detail, onWarn });
          if (fanOut && aloneDisagrees(probeRuns)) return { disagreed: true, runs: probeRuns };
          if (shouldStopEarly(probeRuns)) break;
        }
        if (overlap && mustConfirmAlone(probeRuns, confirmRuns)) return { deferred: true, runs: probeRuns.slice(0, -1) };
        if (bail && needsUnbailedRerun(probeRuns, confirmRuns)) {
          bail = false;
          probeRuns.length = 0;
          onBailRerun();
          continue;
        }
        break;
      }
      detail.probeRuns = probeRuns.map(({ timeouts, loadMessage, failedTests, unbailed, ...run }) => run);
      const provisional = classify({ defenders, anchor: state.anchor, baselineRuns: detail.baselineRuns, probeRuns, confirmRuns });

      if (provisional.verdict === 'survived') {
        const contended = Boolean(overlap && overlap.active > 1);
        subjectReached = await negativeControl({ file: fault.file, defenders, iso, runDefenders, fatalEditFor, cache: controlCache, stage, bypassCache: allAlone || contended });
        if (subjectReached !== undefined) detail.negativeControl = subjectReached ? 'reached' : 'not-reached';
        if (subjectReached === false) {
          const note = await foreignServerNote(iso.projectDir, defenders);
          if (note) detail.message = note.slice(0, 1024);
          onWarn(`${claim.id}/${fault.id}: the defenders stayed green with ${fault.file} replaced by something that cannot compile, so they never execute it. Every verdict about this file would be about their reach, not their assertions — reported as unverifiable rather than as a survivor.`);
        }
      }

      const broader = allTests.filter((t) => !defenders.includes(t));
      const plan = escalationPlan({ verdict: provisional.verdict, subjectReached, escalate, broaderCount: broader.length });
      if (plan === 'skipped-no-test-outside-defenders') detail.escalationSkipped = 'no-test-outside-defenders';
      if (plan === 'run') {
        const scope = scopeEscalation ? computeEscalationScope({ projectDir: iso.projectDir, target: fault.file, tests: allTests, defenders, commandRunner, resolver: tree.escalationResolver?.() }) : undefined;
        const escalationTests = scope ? scope.tests : allTests;
        if (scope && scope.ran === 0) {
          detail.escalationSkipped = 'no-test-reaches-target';
          detail.escalationScope = { ran: 0, skipped: scope.skipped };
        } else {
          let fold = escalationStart();
          let escalationWarm = tree.warmOk;
          for (let i = 0; i < confirmRuns; i++) {
            stage('escalation', i + 1, confirmRuns);
            const warm = escalationWarm && warmRunAllowed({ kind: 'escalation', ranHere: i, earlier: fold.runs.map((r) => r.outcome) });
            const result = await runDefenders(escalationTests, [], warm ? { warm: { target: written } } : undefined);
            if (result.warmFellBack) escalationWarm = false;
            fold = foldEscalationRun(fold, result);
            if (fold.stoppedEarly) break;
          }
          Object.assign(detail, escalationResult(fold, confirmRuns));
          if (scope) detail.escalationScope = { ran: scope.ran, skipped: scope.skipped, ...(scope.fallback ? { fallback: scope.fallback } : {}) };
        }
      }
    } finally {
      mutation.restore();
      if (mutation.restoreSkipped) detail.restoreSkipped = mutation.restoreSkipped;
    }
  }
  return finalizeFault(state, tree, { detail, rawProbeRuns, subjectReached });
}
