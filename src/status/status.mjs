import { existsSync, readFileSync, lstatSync, realpathSync } from 'node:fs';
import { join, relative, isAbsolute, sep } from 'node:path';
import { readSpecDoc } from '../evidence/writer.mjs';
import { loadClaims, defaultClaimsPath, claimsSourceOf } from '../claims/load.mjs';
import { gate } from '../baseline/baseline.mjs';
import { hashFile, sha256 } from '../util/hash.mjs';
import { resolveDefenders } from '../probe/runners/shared.mjs';
import { discoverDefenders } from '../probe/discover.mjs';
import { defenderSelection, sameClaimMetadata } from '../probe/attribution.mjs';
import { createDependencyHasher, dependencyChanges, instrumentOf } from '../probe/dependencies.mjs';
import { coAuthorshipWarning, exceptionOnlyWarning, sortForReport, renderOrigins, renderOriginPolicy } from '../render.mjs';
import { evaluateOriginPolicy } from '../probe/origin-policy.mjs';
import { declaredOriginSummary } from '../../spec/lib/origins.mjs';
import { computeChangedGate, defaultIgnorePath, unsupportedTally, describeLanguages } from '../gate/changed.mjs';
const intentHandoff = 'Author intent from independent specs, tickets, or incidents before accepting proposed faults.';
import { headSha, isAncestor, repoRoot } from '../git.mjs';
import { availableParallelism } from 'node:os';
import { computeAdvice, renderAdvice } from './advice.mjs';
import { scanOrphans, STATUS_BUDGET_MS } from '../clean/orphans.mjs';
import { scratchRoot } from '../scratch-dir.mjs';
import { resolveProbeScope } from '../probe/scope.mjs';
import { checkAnchorLocations } from '../claims/anchors.mjs';
import { computeClaimedSurface, needsClaimExpansion } from './surface.mjs';
import { projectAnnotationAdvisory } from '../claims/annotations.mjs';
import { thinClaims, renderThin } from '../claims/thin.mjs';
import { STALE_WHY } from '../evidence/carry.mjs';

export const faultContentHash = (fault) => sha256(`${fault.find}\n${fault.replace}`);

const candidateReason = (surface, candidate) => surface.history.available
  ? `${candidate.file}, the highest-churn unclaimed module in the last ${surface.history.commitsRead} commit${surface.history.commitsRead === 1 ? '' : 's'}`
  : `${candidate.file}, the first unclaimed module by path because git history is unavailable`;

const P = (projectDir) => ({
  claims: defaultClaimsPath(projectDir),
  evidence: join(projectDir, '.testguard', 'evidence.json'),
  provisional: join(projectDir, '.testguard', 'evidence-provisional.json'),
  baseline: join(projectDir, '.testguard', 'baseline.json'),
});

/**
 * The single answer to "where is this project and what happens next".
 * Reads the claims file, evidence, baseline and the working tree; never
 * trusts a cached verdict whose inputs have changed.
 */
/**
 * `evidence` overrides the project's own evidence file: a document taken on
 * ANOTHER commit (CI's, fetched as an artifact) is legitimate input. Staleness
 * is computed from the recorded input hashes exactly as for a local run, so a
 * foreign document is trusted only for the faults whose inputs still match.
 *
 * `only` (claim ids) asks the same question of a selection: the claims file,
 * its anchors and the evidence are narrowed to those claims, and everything
 * that belongs to the rest of the file (unclaimed changes, the claimed
 * surface) is left out. A `--claim` or `--changed` run reports that view as
 * `run.scope.state`/`run.scope.next`, so the selection is never told to repair
 * something it did not select. The whole-file answer is the call without `only`.
 */
export function computeStatus(options) {
  const doc = computeStatusCore(options);
  // Speed advice (#270) is about the whole project: a selection's view and a
  // caller that asked for none get none.
  if (options.only || options.advice === false) return doc;
  const advice = statusAdvice(doc, options);
  if (advice.length) doc.advice = advice;
  return doc;
}

/**
 * The advice lines for a status document: read the evidence it read, ask the
 * machine its CPU count, and — when the next step is a probe and a base is
 * known — how many claims the change since that base can affect.
 */
function statusAdvice(doc, { projectDir, toolVersion, paths = P(projectDir), changedRef, includeDirty = false, evidence: evidenceOverride, cpus = availableParallelism(), adviseChange = false }) {
  let evidence;
  const evidenceFile = evidenceOverride ?? paths.evidence;
  try { if (existsSync(evidenceFile)) evidence = readSpecDoc('evidence', evidenceFile); } catch { evidence = undefined; }
  let changed;
  // Selecting by change walks every claim's import closure: seconds on a large
  // project. Only a caller that asked about a change pays for it, never a
  // session-start brief (#270).
  if (adviseChange && changedRef && doc.next?.action === 'probe' && doc.counts.claims > 0 && existsSync(paths.claims)) {
    try {
      const claims = loadClaims(paths.claims);
      const scope = resolveProbeScope({ projectDir, claims, ref: changedRef, includeDirty, timeoutMs: 10_000 });
      if (scope.outcome !== 'undetermined') changed = { selected: scope.selected.length, total: claims.claims.length, ref: changedRef };
    } catch { changed = undefined; }
  }
  let root;
  try { root = repoRoot(projectDir); } catch { root = undefined; }
  // A bounded look under the scratch root (#311); never a reason for status to fail or to wait.
  let orphans = 0;
  try { orphans = scanOrphans(scratchRoot(), { deadline: Date.now() + STATUS_BUDGET_MS }).orphans.filter((o) => o.kind !== 'owner-record').length; } catch { orphans = 0; }
  return computeAdvice({ evidence, cpus, changed, root, toolVersion: toolVersion ?? '0.0.0', orphans });
}

function computeStatusCore({ projectDir, toolVersion, generatedAt = new Date().toISOString(), paths = P(projectDir), max = 20, changedRef, includeDirty = false, evidence: evidenceOverride, only }) {
  const rel = (p) => relative(projectDir, p) || '.';
  const doc = {
    schemaVersion: 1,
    tool: { name: 'testguard', version: toolVersion ?? '0.0.0' },
    generatedAt,
    state: 'no-claims',
    next: { action: 'scaffold', command: 'testguard scaffold <source-file>', why: `No testguard.claims.json in this project. Scaffold proposes mechanical faults, not intent. ${intentHandoff}` },
    provisional: false,
    counts: { claims: 0, faults: 0 },
    stale: [],
    invalidFaults: [],
    changedFaults: [],
    findings: [],
    notes: [],
    paths: {},
  };
  // ── Claim coverage of the change, when a reference is known ──
  // Computed before anything about evidence: a change that touches unclaimed
  // code is the finding every field report shared, and TestGuard is silent
  // about unclaimed code by construction. The claim is written first.
  // The reference is the caller's: this function never reads the environment,
  // so a library caller or a test in a temp directory is never surprised by CI.
  const ref = changedRef;
  let changes;
  if (ref) {
    const g = computeChangedGate({ projectDir, ref, includeDirty, toolVersion });
    changes = { ref: g.ref, base: g.base, includeDirty: g.includeDirty, changed: g.changed, evaluated: g.evaluated, excluded: g.excluded.length, uncovered: g.uncovered, reliedOn: g.reliedOn, expired: g.expired };
    if (g.nested?.length) changes.nested = g.nested;
    const unsupported = unsupportedTally(g.excluded);
    if (unsupported) changes.unsupported = unsupported;
    doc.changes = changes;
    if (existsSync(defaultIgnorePath(projectDir))) doc.paths.ignore = rel(defaultIgnorePath(projectDir));
  }
  const unclaimedWhy = () => {
    const files = changes.uncovered.map((u) => u.file);
    return `${files.length} changed file${files.length === 1 ? '' : 's'} since ${changes.ref} carr${files.length === 1 ? 'ies' : 'y'} no claim and no excusing ignore entry: ${files.slice(0, 3).join(', ')}${files.length > 3 ? ', …' : ''}. State the claim before writing more code — TestGuard is silent about unclaimed code by construction. ${intentHandoff}`;
  };

  if (!existsSync(paths.claims)) {
    doc.surface = computeClaimedSurface({ projectDir });
    const candidate = doc.surface.rankedUnclaimed[0];
    if (candidate && !changes?.uncovered.length) {
      doc.next = { action: 'scaffold', command: `testguard scaffold ${candidate.file}`, why: `${doc.surface.sourceModules} source module${doc.surface.sourceModules === 1 ? '' : 's'} exist and none carries a claim. Start with ${candidateReason(doc.surface, candidate)}. ${intentHandoff}`, file: candidate.file };
    }
    if (changes?.uncovered.length) {
      const u = changes.uncovered[0];
      doc.next = { action: 'scaffold', command: `testguard scaffold ${u.file}`, why: `No testguard.claims.json in this project, and ${unclaimedWhy()}`, file: u.file };
    }
    return doc;
  }
  const source = claimsSourceOf(projectDir, paths.claims);
  // An external claims file is named by hash, never by path: a relative path out of the project is a private path and a consumer that rejects `..` could not read it.
  if (source) doc.claimsSource = source;
  else doc.paths.claims = rel(paths.claims);

  const whole = loadClaims(paths.claims);
  const claims = only ? { ...whole, claims: whole.claims.filter((c) => only.includes(c.id)) } : whole;
  doc.origins = declaredOriginSummary(claims.claims);
  if (claims.claims.length) doc.notes.push(...projectAnnotationAdvisory(projectDir, claims, { customClaims: paths.claims !== defaultClaimsPath(projectDir) }).notes);
  const thin = thinClaims(claims.claims);
  if (thin.length) doc.thinClaims = thin;
  doc.counts.claims = claims.claims.length;
  doc.counts.faults = claims.claims.reduce((n, c) => n + c.faults.length, 0);
  doc.surface = computeClaimedSurface({ projectDir, claims });
  if (claims.claims.length === 0 && !changes?.uncovered.length) {
    doc.next = { action: 'scaffold', command: 'testguard scaffold <source-file>', why: `No claims have been declared; no verification was performed. ${intentHandoff}` };
    return doc;
  }
  const faultIndex = new Map();
  for (const c of claims.claims) for (const f of c.faults) faultIndex.set(`${c.id}/${f.id}`, { claim: c, fault: f });

  if (!only && changes && changes.uncovered.length > 0) {
    const u = changes.uncovered[0];
    doc.state = 'unclaimed-changes';
    doc.next = { action: 'claim', command: u.suggestion, why: unclaimedWhy(), file: u.file };
    return doc;
  }

  const anchors = checkAnchorLocations(projectDir, claims);
  doc.invalidFaults = anchors.results
    .filter((result) => result.status !== 'ok')
    .map(({ claimId, faultId, file, status: reason, hits, expected }) => ({ claimId, subjectId: faultId, file, reason, hits, expected }));
  if (doc.invalidFaults.length) {
    const first = doc.invalidFaults[0];
    doc.state = 'invalid-anchors';
    doc.next = {
      action: 'repair-fault',
      command: 'testguard claims --check-anchors',
      why: `${doc.invalidFaults.length} fault anchor${doc.invalidFaults.length === 1 ? '' : 's'} no longer locate exactly. Repair ${first.claimId}/${first.subjectId} in testguard.claims.json without changing what the fault means, then re-probe.`,
      target: { claimId: first.claimId, subjectId: first.subjectId, file: first.file },
    };
    return doc;
  }

  const evidenceFile = evidenceOverride ?? paths.evidence;
  const hasEvidence = existsSync(evidenceFile);
  const hasProvisional = existsSync(paths.provisional);
  if (hasProvisional) doc.paths.provisionalEvidence = rel(paths.provisional);
  if (!hasEvidence) {
    if (hasProvisional) {
      doc.state = 'provisional-only';
      doc.provisional = true;
      doc.next = { action: 'probe', command: 'testguard probe --confirm 3', why: 'Only provisional (sub-N) evidence exists; nothing is confirmed until the defenders agree three times.' };
    } else {
      doc.state = 'unprobed';
      doc.next = { action: 'probe', command: 'testguard probe', why: `${doc.counts.claims} claims / ${doc.counts.faults} faults have never been probed.` };
    }
    return doc;
  }
  doc.paths.evidence = rel(evidenceFile);
  doc.evidenceSource = evidenceOverride ? 'provided' : 'local';
  const fullEvidence = readSpecDoc('evidence', evidenceFile);
  if (fullEvidence.run?.provisional === true) doc.provisional = true;
  const evidence = only ? { ...fullEvidence, records: fullEvidence.records.filter((r) => only.includes(r.claim.id)) } : fullEvidence;
  // Offline status cannot collect native runner/configuration membership.
  // Only reuse the selection; a saved pass is never current freshness proof.
  if (!only && evidence.originPolicy) doc.originPolicy = evaluateOriginPolicy({ claims, evidence, eligibleKinds: evidence.originPolicy.eligibleKinds, fresh: false });
  // A verdict is about a commit. When the evidence describes a different one,
  // say both: "looks right and is not" is the failure mode this prevents.
  // A converged document (#293): say how much of it no defender ran for.
  const carried = evidence.records.filter((r) => r.carried === 'inputs-match').length;
  if (carried) doc.notes.push(`${carried} record${carried === 1 ? ' was' : 's were'} carried from ${fullEvidence.run.scope?.carriedFrom ?? 'an earlier run'} by a scoped probe: inputs unchanged, defenders not run, environment not re-checked since; the full probe (testguard probe) re-verifies them`);
  doc.evidenceHead = evidence.run.repo.snapshot ?? evidence.run.repo.head;
  const localHead = (() => { try { return headSha(projectDir); } catch { return null; } })();
  if (localHead) doc.head = localHead;

  const baseline = existsSync(paths.baseline) ? readSpecDoc('baseline', paths.baseline) : undefined;
  if (baseline) doc.paths.baseline = rel(paths.baseline);

  // ── Baseline provenance: informational, never a state. A baseline frozen
  // from a snapshot or a dirty tree names the PARENT of the commit that carries
  // its tests; once HEAD moved on, say so and name the way to re-stamp. ──
  if (baseline?.head) {
    const head = headSha(projectDir);
    if (head && head !== baseline.head) {
      if (baseline.snapshot || baseline.dirty) doc.notes.push(`baseline was frozen from a ${baseline.snapshot ? 'working-tree snapshot' : 'dirty tree'} at ${baseline.head.slice(0, 7)}; HEAD is ${head.slice(0, 7)} — it predates the commit that carries its tests. After a clean probe of HEAD reproduces the same fingerprints: testguard baseline --restamp`);
      else if (!isAncestor(projectDir, baseline.head, head)) doc.notes.push(`baseline head ${baseline.head.slice(0, 7)} is not an ancestor of HEAD ${head.slice(0, 7)} (rewritten or foreign history); re-probe and re-baseline if the fingerprints changed`);
    }
  }

  // ── Staleness: does the evidence still describe this claims file and this tree? ──
  const probed = new Map(evidence.records.map((r) => [`${r.claim.id}/${r.subject.id}`, r]));
  const discoveryHashCache = new Map();
  // The same closure walk and the same comparison `probe` uses to decide reuse,
  // so a changed import is stale here exactly when a re-probe would re-measure.
  let dependencyHasher;
  for (const key of faultIndex.keys()) if (!probed.has(key)) doc.stale.push(`fault ${key} has never been probed`);
  for (const [key, r] of probed) {
    const cur = faultIndex.get(key);
    if (!cur) { doc.stale.push(`fault ${key} was probed but is no longer in the claims file`); continue; }
    if (!sameClaimMetadata(r.claim, cur.claim)) doc.stale.push(`claim metadata for ${key} changed since it was probed`);
    // A converging probe found this record's inputs did not match the tree it
    // probed (#293), by the full reuse predicate, which sees more than this
    // loop does (the test universe, discovery, the type check): stale, so
    // status and baseline give the same answer.
    if (r.carried === 'inputs-changed') doc.stale.push(`${key} was kept stale by a scoped probe: ${STALE_WHY}`);
    for (const [file, recordedHash] of Object.entries(r.inputs.discoveryHashes ?? {})) {
      if (!discoveryHashCache.has(file)) {
        let currentHash = null;
        try {
          const path = join(projectDir, file);
          const inside = relative(realpathSync(projectDir), realpathSync(path));
          if (!isAbsolute(inside) && inside !== '..' && !inside.startsWith(`..${sep}`) && lstatSync(path).isFile()) currentHash = hashFile(path);
        } catch { /* Missing/unreadable discovery inputs are stale, not fresh. */ }
        discoveryHashCache.set(file, currentHash);
      }
      if (discoveryHashCache.get(file) !== recordedHash) doc.stale.push(`${file} discovery input changed or became unavailable since ${key} was probed`);
    }
    if (r.subject.contentHash && r.subject.contentHash !== faultContentHash(cur.fault)) {
      doc.changedFaults.push({ claimId: cur.claim.id, subjectId: cur.fault.id, previousVerdict: r.verdict, file: cur.fault.file });
      doc.stale.push(`fault ${key} changed since it was probed (was ${r.verdict})`);
    }
    const target = join(projectDir, cur.fault.file);
    if (existsSync(target) && hashFile(target) !== r.inputs.targetHash) doc.stale.push(`${cur.fault.file} changed since ${key} was probed`);
    const selection = defenderSelection(cur.claim, cur.fault);
    const defenders = selection.requested.length ? resolveDefenders(projectDir, selection.requested) : discoverDefenders(projectDir, cur.fault.file);
    const priorOrigin = r.defenders.selectionSource ?? (r.defenders.requested.length ? 'claim' : 'discovery');
    if (priorOrigin !== selection.selectionSource || JSON.stringify(r.defenders.requested) !== JSON.stringify(selection.requested) || JSON.stringify([...r.defenders.resolved].sort()) !== JSON.stringify([...defenders].sort())) {
      doc.stale.push(`defender selection for ${key} changed since it was probed`);
    }
    for (const d of defenders) {
      const h = r.inputs.defenderHashes[d];
      if (!h) doc.stale.push(`${d} now defends ${key} but was not probed`);
      else if (existsSync(join(projectDir, d)) && hashFile(join(projectDir, d)) !== h) doc.stale.push(`${d} changed since ${key} was probed`);
    }
    dependencyHasher ??= createDependencyHasher(projectDir);
    const roots = [cur.fault.file, ...defenders];
    doc.stale.push(...dependencyChanges(r.inputs, dependencyHasher.inputsFor(roots), key, { roots }));
  }
  // The instrument rule `probe` applies before any record (reusableRun): one
  // line for the whole document, because it re-measures every record at once.
  // Only when the caller says which TestGuard is asking; a library caller
  // that names no version has nothing to compare.
  if (toolVersion !== undefined && evidence.records.length) {
    const current = instrumentOf(projectDir, toolVersion);
    const recorded = evidence.run.instrument;
    if (evidence.tool?.version !== toolVersion || recorded?.toolVersion !== toolVersion) {
      doc.stale.unshift(`evidence was measured by TestGuard ${recorded?.toolVersion ?? evidence.tool?.version ?? 'unknown'} and this is ${toolVersion}; the next probe re-measures every record`);
    } else if (recorded?.digest !== current.digest) {
      doc.stale.unshift('resolver or runner configuration (tsconfig paths, vite/vitest aliases, package.json imports, runner config, lockfiles) changed since the evidence was measured; the next probe re-measures every record');
    }
  }
  doc.stale = [...new Set(doc.stale)];

  // ── Findings, gated against the baseline ──
  const g = gate(evidence.records, baseline);
  const counts = {};
  for (const r of evidence.records) counts[r.verdict] = (counts[r.verdict] ?? 0) + 1;
  doc.counts.byVerdict = counts;
  // L3 independence and observed flakiness, as numbers rather than adjectives.
  const kills = evidence.records.filter((r) => r.verdict === 'killed');
  if (kills.length) doc.counts.killedCoAuthored = kills.filter((r) => r.detail.independence?.class === 'co-authored').length;
  if (kills.length) doc.counts.killedExceptionOnly = kills.filter((r) => r.detail.killKind === 'exception-only').length;
  const flaky = evidence.records.filter((r) => r.detail.flakeRate?.failures > 0);
  if (flaky.length) {
    doc.counts.flakyDefenderSets = new Set(flaky.map((r) => r.defenders.resolved.join('\n'))).size;
    doc.counts.worstFlakeRate = Math.max(...flaky.map((r) => r.detail.flakeRate.failures / r.detail.flakeRate.runs));
  }
  doc.counts.new = g.new.length + g.belowFloor.length;
  doc.counts.baselined = g.baselined.length;
  const ranked = [...sortForReport([...g.new, ...g.belowFloor]), ...sortForReport(g.baselined)];
  doc.findings = ranked.slice(0, max).map((r) => ({
    fingerprint: r.fingerprint, claimId: r.claim.id, subjectId: r.subject.id, verdict: r.verdict,
    ...(r.detail.reason ? { reason: r.detail.reason } : {}), severity: r.claim.severity,
    ...(r.subject.file ? { file: r.subject.file } : {}), ...(r.rank ? { rank: r.rank.score } : {}),
    isNew: !g.baselined.includes(r),
  }));

  // ── State and next ──
  const changedSurvivor = doc.changedFaults.find((c) => c.previousVerdict !== 'killed');
  if (changedSurvivor) {
    doc.state = 'evidence-stale';
    doc.next = {
      action: 'review-fault-change',
      command: `testguard probe --claim ${changedSurvivor.claimId} --include-dirty`,
      why: `Fault ${changedSurvivor.claimId}/${changedSurvivor.subjectId} was edited after it ${changedSurvivor.previousVerdict}. Editing a claim is allowed, but a weakened fault is the cheapest way to make a finding vanish without a test — confirm the edit is a correction, then re-probe.`,
      target: { claimId: changedSurvivor.claimId, subjectId: changedSurvivor.subjectId, file: changedSurvivor.file, verdict: changedSurvivor.previousVerdict },
    };
    return doc;
  }
  if (doc.stale.length) {
    doc.state = 'evidence-stale';
    doc.next = { action: 'probe', command: 'testguard probe --include-dirty', why: `${doc.stale.length} input${doc.stale.length === 1 ? '' : 's'} changed since the evidence was taken: ${doc.stale.slice(0, 3).join('; ')}${doc.stale.length > 3 ? '; …' : ''}.` };
    return doc;
  }
  const top = doc.findings.find((f) => f.isNew);
  if (top) {
    doc.state = 'unproven';
    const cur = faultIndex.get(`${top.claimId}/${top.subjectId}`);
    const { requested } = defenderSelection(cur.claim, cur.fault);
    const defenders = requested.length ? resolveDefenders(projectDir, requested) : discoverDefenders(projectDir, cur.fault.file);
    const where = defenders[0] ?? `a new test file that imports ${cur.fault.file}`;
    const whyByVerdict = {
      survived: `${top.claimId}/${top.subjectId} (${top.severity}) survived: "${cur.claim.statement}" can be false with the suite green.`,
      nocover: `${top.claimId}/${top.subjectId} (${top.severity}) has no defender: no test file imports ${cur.fault.file}.`,
      unverifiable: `${top.claimId}/${top.subjectId} cannot be probed (${top.reason ?? 'anchor'}); fix the fault definition in testguard.claims.json, not the code.`,
      'fault-invalid': `${top.claimId}/${top.subjectId}'s replacement does not load or type-check${top.reason ? ` (${top.reason})` : ''}; fix the fault definition.`,
      timeout: `${top.claimId}/${top.subjectId} makes the defenders hang; a hang is not a detection — write an assertion that fails on it.`,
      'flaky-defender': `${top.claimId}/${top.subjectId}'s defenders are not reliably green (${top.reason ?? ''}); fix the flake before any verdict can be trusted.`,
    };
    const fixClaim = ['unverifiable', 'fault-invalid'].includes(top.verdict);
    doc.next = {
      action: fixClaim ? 'probe' : 'write-test',
      command: fixClaim
        ? `edit ${top.claimId}/${top.subjectId} in testguard.claims.json, then: testguard probe --claim ${top.claimId} --include-dirty`
        : `write a test in ${where} that fails on ${top.claimId}/${top.subjectId} and passes on HEAD, then: testguard admit ${defenders[0] ?? '<that test file>'} --claim ${top.claimId}`,
      why: whyByVerdict[top.verdict] ?? `${top.claimId}/${top.subjectId} is ${top.verdict}.`,
      target: { claimId: top.claimId, subjectId: top.subjectId, ...(top.file ? { file: top.file } : {}), verdict: top.verdict },
    };
    return doc;
  }
  doc.state = 'clean';
  const unprovenTotal = evidence.records.filter((r) => r.verdict !== 'killed').length;
  if (unprovenTotal > 0 && !baseline) {
    doc.next = { action: 'baseline', command: 'testguard baseline', why: `${unprovenTotal} unproven finding${unprovenTotal === 1 ? '' : 's'} with no baseline; freeze them so only new ones gate from here.` };
  } else {
    doc.next = { action: 'none', command: 'testguard probe', why: unprovenTotal ? `${unprovenTotal} baselined finding${unprovenTotal === 1 ? '' : 's'} remain; nothing new. Re-probe after changing code, tests or claims.` : 'Every claim is defended. Re-probe after changing code, tests or claims; add a claim for every new invariant.' };
  }
  if (!only && needsClaimExpansion(doc.surface)) {
    const candidate = doc.surface.rankedUnclaimed[0];
    doc.next = {
      action: 'claim',
      command: `testguard scaffold ${candidate.file}`,
      why: `The existing claims are defended, but only ${doc.surface.claimedModules} of ${doc.surface.sourceModules} source modules carry a claim. Expand the denominator at ${candidateReason(doc.surface, candidate)}. ${intentHandoff}`,
      file: candidate.file,
    };
  }
  return doc;
}

export function renderStatus(doc) {
  const lines = [];
  if (doc.evidenceSource === 'provided') {
    lines.push(`evidence: ${doc.paths.evidence} (provided)` + (doc.evidenceHead ? ` describes ${doc.evidenceHead.slice(0, 7)}` : '') + (doc.head && doc.evidenceHead && doc.head !== doc.evidenceHead ? `; this tree is ${doc.head.slice(0, 7)}` : ''));
  }
  lines.push(`state: ${doc.state}${doc.provisional ? ' (provisional)' : ''} — ${doc.counts.claims} claims / ${doc.counts.faults} faults` + (doc.counts.byVerdict ? `; ${Object.entries(doc.counts.byVerdict).map(([k, v]) => `${v} ${k}`).join(', ')}; ${doc.counts.new ?? 0} new, ${doc.counts.baselined ?? 0} baselined` : '')
  );
  if (doc.config) lines.push(`config: ${doc.config.file} sets ${doc.config.keys.length ? doc.config.keys.join(', ') : 'nothing'} for the commands that run tests (--no-config ignores it)`);
  if (doc.origins) lines.push(renderOrigins(doc.origins));
  lines.push(...renderThin(doc.thinClaims ?? []));
  if (doc.originPolicy) lines.push(renderOriginPolicy(doc.originPolicy, { basis: 'offline' }));
  if (doc.surface) {
    const s = doc.surface;
    const history = s.history.available ? `last ${s.history.commitsRead} commit${s.history.commitsRead === 1 ? '' : 's'}` : 'git history unavailable';
    lines.push(`surface:  ${s.claimedModules} of ${s.sourceModules} source modules carry a claim; ${s.highChurn.claimed} of ${s.highChurn.modules} highest-churn modules claimed (${history})`);
    if (s.unsupportedModules) lines.push(`unsupported: ${s.unsupportedModules.total} more source file${s.unsupportedModules.total === 1 ? '' : 's'} in languages TestGuard cannot probe (${describeLanguages(s.unsupportedModules)})`);
    for (const item of s.rankedUnclaimed.slice(0, 3)) lines.push(`UNCLAIMED ${item.file} — ${item.changes} change${item.changes === 1 ? '' : 's'} in history window${item.riskSignals.length ? `; path risk: ${item.riskSignals.join(', ')}` : ''}`);
  }
  const coAuthored = doc.counts.killedCoAuthored ?? 0;
  const kills = doc.counts.byVerdict?.killed ?? 0;
  if (coAuthored) lines.push(`evidence: ${coAuthorshipWarning(coAuthored, kills)}`);
  if (doc.counts.killedExceptionOnly) lines.push(`evidence: ${exceptionOnlyWarning(doc.counts.killedExceptionOnly, kills)}`);
  if (doc.changes) {
    const c = doc.changes;
    lines.push(`changes:  ${c.changed} file${c.changed === 1 ? '' : 's'} since ${c.ref}; ${c.evaluated} evaluated, ${c.excluded} excluded, ${c.uncovered.length} unclaimed`);
    if (c.unsupported) lines.push(`unsupported: ${c.unsupported.total} changed file${c.unsupported.total === 1 ? '' : 's'} in languages TestGuard cannot probe (${describeLanguages(c.unsupported)}); ${c.unsupported.total === 1 ? 'it was' : 'they were'} not evaluated`);
    for (const u of c.uncovered) lines.push(`UNCLAIMED ${u.file} (${u.kind}) → ${u.suggestion}`);
    for (const r of c.reliedOn) lines.push(`excused   ${r.files.join(', ')} by ignore "${r.pattern}": ${r.reason}`);
    for (const e of c.expired) lines.push(`EXPIRED   ignore "${e.pattern}" no longer excuses ${e.files.join(', ')}`);
    for (const n of c.nested ?? []) lines.push(`delegated ${n.files.length} file(s) belong to ${n.project}/; run testguard gate ${n.project} --changed ${c.ref}${c.includeDirty ? ' --include-dirty' : ''}; child coverage has not been evaluated here`);
  }
  for (const c of doc.changedFaults) lines.push(`CHANGED   ${c.claimId}/${c.subjectId} edited since it ${c.previousVerdict} (${c.file})`);
  for (const f of doc.invalidFaults ?? []) lines.push(`INVALID   ${f.claimId}/${f.subjectId} ${f.reason}: ${f.hits} hits, expected ${f.expected} (${f.file})`);
  for (const s of doc.stale.slice(0, 8)) lines.push(`stale     ${s}`);
  for (const n of doc.notes ?? []) lines.push(`note      ${n}`);
  lines.push(...renderAdvice(doc.advice ?? []));
  lines.push(`next:     [${doc.next.action}] ${doc.next.command}`);
  lines.push(`why:      ${doc.next.why}`);
  return lines.join('\n');
}
