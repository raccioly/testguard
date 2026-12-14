import { resetInterpreterCache } from '../probe/runners/python.mjs';
import { existsSync, rmSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { git, GitError, NO_HOOKS, repoRoot, headSha } from '../git.mjs';
import { withScratchBase } from '../scratch-dir.mjs';
import { createScratch, PreconditionError } from '../probe/worktree.mjs';
import { selectRunner, discoverRunnerManifest, RUNNERS, OWNED_RUNNERS, mergeRuns } from '../probe/runners/index.mjs';
import { parseCommandTemplate } from '../probe/runners/shared.mjs';
import { fileImportRelation } from '../probe/rank.mjs';
import { IS_PY_TEST, pyFileImports } from '../probe/pyimports.mjs';
import { isPython } from '../probe/discover.mjs';
import { matchTestGlobs } from '../probe/test-globs.mjs';
import { labelDiff } from './label.mjs';
import { isKillRun } from '../probe/kill-kind.mjs';
import { wilsonInterval, roundTo } from '../../spec/lib/wilson.mjs';

const TEST_RE = /(^|\/)(__tests__|tests?)\//;
const IS_TEST = (f) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(f) || IS_PY_TEST.test(f) || TEST_RE.test(f);
const SOURCE_EXT = /\.([cm]?[jt]sx?|py)$/;

/**
 * Fix commits in a range: those that change source AND a test together.
 *
 * That pairing is the signal a human confirmed a defect — someone changed
 * behaviour and shipped a test for it — which is what makes bug replay ground
 * truth rather than a synthetic mutant of arguable relevance.
 */
export function findFixCommits({ dir, range, projectDir }) {
  // In a monorepo a fix commit routinely touches several packages. Only the
  // files under THIS project can be reverted or run here, so scope to them
  // and drop a commit that has no source-and-test pair inside the project —
  // otherwise most of the corpus comes back `revert-did-not-apply`, which
  // looks like a tooling failure and hides the real verdicts.
  const scope = projectDir && projectDir !== dir ? relative(dir, projectDir).split('\\').join('/') : '';
  const inScope = (f) => !scope || f === scope || f.startsWith(`${scope}/`);
  if (String(range).startsWith('-')) throw new PreconditionError(`cannot read the range ${range}: range cannot start with -`, 'ref-unresolved');
  let log;
  try {
    log = git(['log', '--no-merges', '--format=%H%x1f%s', '--end-of-options', range], dir);
  } catch (e) {
    if (e instanceof GitError) throw new PreconditionError(`cannot read the range ${range}: ${e.message.split('\n')[0]}`, 'ref-unresolved');
    throw e;
  }
  const out = [];
  for (const line of log.split('\n').filter(Boolean)) {
    const [commit, subject] = line.split('\x1f');
    const files = git(['show', '--name-only', '--format=', '--diff-filter=d', commit], dir).split('\n').filter(Boolean);
    const source = files.filter((f) => inScope(f) && SOURCE_EXT.test(f) && !IS_TEST(f));
    const tests = files.filter((f) => inScope(f) && IS_TEST(f));
    if (source.length === 0 || tests.length === 0) continue;
    out.push({ commit, subject, source, tests });
  }
  return out;
}

/**
 * De-duplicate by patch-id. A dual-branch topology carries the same fix under
 * two or three shas; counting it twice corrupts the corpus the calibration is
 * computed from, and it was a real defect in the first harness.
 */
export function dedupeByPatch({ dir, commits }) {
  const seen = new Map();
  const unique = [];
  for (const c of commits) {
    // `git patch-id` reads the patch on stdin, which git() does not do.
    const r = spawnSync('git', ['patch-id', '--stable'], { cwd: dir, encoding: 'utf8', input: (() => { try { return git(['show', c.commit], dir); } catch { return ''; } })() });
    const patchId = r.status === 0 ? (r.stdout.trim().split(' ')[0] || null) : null;
    const id = patchId || c.commit;
    if (seen.has(id)) continue;
    seen.set(id, c.commit);
    unique.push({ ...c, patchId: id });
  }
  return { unique, duplicates: commits.length - unique.length };
}

/**
 * Would the suite as it stood have caught this bug?
 *
 * For each fix: check out the fix, revert ONLY its source files to the
 * parent, delete the test files the fix shipped, and run what remains. A
 * fix's own test proves nothing about what the suite knew before it.
 *
 * Runs in a scratch worktree; the caller's tree is never touched.
 */
export const replay = (options) => withScratchBase(options.scratchBase, () => replayIn(options));

async function replayIn({
  projectDir,
  range,
  confirmRuns = 3,
  budgetMs = 120_000,
  commandBudget,
  workers = 1,
  serial = workers === 1,
  runnerCommand,
  reportFormat,
  testGlobs = [],
  runnerName = 'auto',
  nodeModules,
  python,
  scratchBase,
  limit,
  toolVersion = '0.0.0',
  onProgress = () => {},
  onStage = () => {},
}) {
  resetInterpreterCache();
  commandBudget?.assertOpen();
  projectDir = realpathSync(resolve(projectDir));
  const root = repoRoot(projectDir);
  if (!headSha(root)) throw new PreconditionError('repository has no commits; there is nothing to replay', 'no-commits');

  const found = findFixCommits({ dir: root, range, projectDir });
  const { unique, duplicates } = dedupeByPatch({ dir: root, commits: found });
  const selected = limit ? unique.slice(0, limit) : unique;
  if (selected.length === 0) {
    throw new PreconditionError(`no fix commits in ${range}: a fix commit changes source and a test together. Widen the range, or this history has none.`, 'no-fix-commits');
  }

  const startedAt = new Date().toISOString();
  const records = [];
  let runnerUsed = RUNNERS[runnerName === 'auto' ? 'vitest' : runnerName];
  let runnerVersion;

  for (const [i, fix] of selected.entries()) {
    commandBudget?.assertOpen();
    onStage({ commit: fix.commit, i: i + 1, n: selected.length, stage: 'prepare' });
    const iso = createScratch({ repoRoot: root, projectDir, ref: fix.commit, scratchBase, nodeModules });
    try {
      const commandTemplate = runnerCommand ? parseCommandTemplate(runnerCommand) : undefined;
      let universe;
      if (commandTemplate) {
        // The adapter's globs know no JUnit or Apex test; `--test-glob` names
        // them (#332). Without it the universe is the adapter's, as before.
        const named = matchTestGlobs(iso.projectDir, testGlobs);
        if (named.length > 0) universe = Object.freeze({ files: Object.freeze([...new Set([...runnerUsed.tests(iso.projectDir), ...named])].sort()) });
      } else {
        const budgetFor = () => commandBudget?.runBudget(budgetMs) ?? budgetMs;
        const sel = await selectRunner({ projectDir: iso.projectDir, sourceDir: projectDir, python, name: runnerName, budgetMs: budgetFor(), budgetFor });
        commandBudget?.assertOpen();
        if (sel.error) throw new PreconditionError(`test runner is not resolvable in the scratch worktree (${sel.error}). Pass --node-modules <path>.`, 'runner-unresolvable');
        runnerUsed = sel.runner;
        runnerVersion = sel.version;
        const manifests = new Map([[runnerUsed, sel.manifest]]);
        // A pinned Python engine is already the Python per-file adapter. Adding
        // the unpinned adapter again would let manifest precedence silently
        // replace `--runner unittest` with pytest (or vice versa).
        const primaryIsPython = ['python', 'pytest', 'unittest'].includes(runnerUsed.name);
        const owned = OWNED_RUNNERS.filter((candidate) => candidate !== runnerUsed && !(candidate.name === 'python' && primaryIsPython));
        for (const candidate of owned) {
          const check = await candidate.check({ projectDir: iso.projectDir, sourceDir: projectDir, python, budgetMs: budgetFor(), budgetFor });
          commandBudget?.assertOpen();
          if (!check.ok) continue;
          try {
            manifests.set(candidate, await discoverRunnerManifest(candidate, check, iso.projectDir, budgetFor()));
          } catch (error) {
            throw new PreconditionError(`${candidate.name}: test discovery failed: ${error.message}`, 'discovery-failed');
          }
        }
        universe = buildReplayRunnerUniverse(runnerUsed, manifests);
      }
      const record = await replayOne({ fix, iso, root, projectDir, python, confirmRuns, budgetMs, commandBudget, workers, serial, commandTemplate, reportFormat, runner: runnerUsed, universe, onStage, index: i + 1, total: selected.length });
      records.push(record);
      onProgress(record);
    } finally {
      iso.cleanup();
    }
  }

  commandBudget?.assertOpen();

  return {
    schemaVersion: 1,
    tool: { name: 'testguard', version: toolVersion },
    run: {
      id: `replay-${startedAt.replace(/[-:.]/g, '').slice(0, 15)}`,
      startedAt,
      finishedAt: new Date().toISOString(),
      range,
      runner: runnerCommand ? { name: 'custom-command', ...(reportFormat === 'junit' ? { reportFormat } : {}) } : { name: runnerUsed.name, ...(runnerVersion ? { version: runnerVersion } : {}) },
      confirmRuns,
      candidates: found.length,
      duplicates,
    },
    records,
  };
}

/**
 * Exact configured test universe for replay. The project runner may list a
 * broad set that overlaps a per-file runner. A file listed by one owned
 * runner belongs to it; primary+owned overlap therefore resolves to owned.
 * Two owned runners listing the same file is ambiguous and fails closed.
 * Filename heuristics are deliberately absent: native manifest membership is
 * the evidence of which configured engine collects a file.
 */
export function buildReplayRunnerUniverse(primary, manifests) {
  const ownerByFile = new Map();
  for (const file of manifests.get(primary)?.files ?? []) ownerByFile.set(file, primary);
  for (const [owner, manifest] of manifests) {
    if (owner === primary) continue;
    for (const file of manifest.files) {
      const previous = ownerByFile.get(file);
      if (previous && previous !== primary && previous !== owner) {
        throw new PreconditionError(`${file} was listed by both ${previous.name} and ${owner.name}; TestGuard cannot choose which configured runner owns it.`, 'defender-ambiguous');
      }
      ownerByFile.set(file, owner);
    }
  }
  return Object.freeze({
    files: Object.freeze([...ownerByFile.keys()].sort()),
    ownerOf(file) { return ownerByFile.get(file); },
    // Vitest project membership (#277): which projects each file runs under.
    projectsOf(owner) { return manifests.get(owner)?.projects; },
  });
}

/** Partition only files proved to belong to the frozen configured universe. */
export function partitionReplayDefenders(files, primary, universe) {
  const groups = new Map([[primary, []]]);
  for (const file of files) {
    const owner = universe.ownerOf(file);
    if (!owner) throw new PreconditionError(`${file} is not in any resolved runner's configured test universe`, 'defender-outside-universe');
    if (!groups.has(owner)) groups.set(owner, []);
    groups.get(owner).push(file);
  }
  if (groups.get(primary).length === 0 && groups.size > 1) groups.delete(primary);
  return groups;
}

async function replayOne({ fix, iso, root, projectDir, python, confirmRuns, budgetMs, commandBudget, workers, serial, commandTemplate, reportFormat, runner, universe, onStage, index, total }) {
  // git reports paths from the REPOSITORY root; the runner and every file
  // operation here work inside the scratch worktree, relative to the PROJECT
  // directory. Map once, and refuse anything that would land outside the
  // worktree: this function deletes files, and a wrong mapping silently
  // deleted them from the real repository.
  const relProject = relative(root, projectDir).split('\\').join('/');
  const rel = (repoPath) => (relProject && repoPath.startsWith(`${relProject}/`) ? repoPath.slice(relProject.length + 1) : repoPath);
  const isoRoot = realpathSync(iso.projectDir);
  const inside = (p) => {
    const abs = realpathSync(dirname(p)) + '/' + basename(p);
    if (!abs.startsWith(isoRoot + '/')) throw new PreconditionError(`refusing to touch ${p}: outside the scratch worktree ${isoRoot}`, 'path-outside-project');
    return abs;
  };
  const base = { commit: fix.commit, patchId: fix.patchId, subject: fix.subject, source: fix.source, removedTests: fix.tests };

  // The label comes from the fix's SOURCE diff only: a test diff describes
  // what was asserted, not what was broken.
  let faultClass;
  try {
    const diff = git(['show', '--format=', '--unified=0', fix.commit, '--', ...fix.source], root);
    faultClass = labelDiff(diff).faultClass;
  } catch {
    faultClass = 'other';
  }

  // Revert only the source, to the fix's parent. A fix routinely ADDS a file
  // as well as changing others, and a file that did not exist at the parent
  // cannot be checked out of it — reverting such a file means removing it.
  // Getting this wrong turns half a real corpus into `revert-did-not-apply`,
  // which reads as a tooling failure and hides every real verdict behind it.
  const existedBefore = [];
  const addedByTheFix = [];
  for (const f of fix.source) {
    try {
      git(['cat-file', '-e', `${fix.commit}^:${f}`], iso.projectDir);
      existedBefore.push(f);
    } catch {
      addedByTheFix.push(f);
    }
  }
  // Every source file is new: this commit ADDS behaviour rather than
  // correcting it. There is no earlier version to have been blind to, so it
  // is not a bug the suite could have caught, and it must not enter a
  // calibration as though it were.
  if (existedBefore.length === 0) {
    return { ...base, faultClass, verdict: 'unverifiable', reason: 'no-prior-version', runs: [{ outcome: 'error', durationMs: 0 }] };
  }
  try {
    if (existedBefore.length) git([...NO_HOOKS, 'checkout', `${fix.commit}^`, '--', ...existedBefore.map(rel)], iso.projectDir);
    for (const f of addedByTheFix) {
      const abs = join(iso.projectDir, rel(f));
      if (existsSync(abs)) rmSync(inside(abs), { force: true });
    }
  } catch (e) {
    return { ...base, faultClass, verdict: 'unverifiable', reason: 'revert-did-not-apply', runs: [{ outcome: 'error', durationMs: 0 }] };
  }

  // A fix's own test proves nothing about what the suite knew before it.
  for (const t of fix.tests) {
    const inWorktree = join(iso.projectDir, rel(t));
    if (existsSync(inWorktree)) rmSync(inside(inWorktree), { force: true });
  }

  // What remains that could possibly notice: the test files importing any
  // reverted source file. `nocover` means nothing does — worse than blind,
  // and a coverage report shows it as a red line you can ignore.
  const all = (universe?.files ?? runner.tests(iso.projectDir)).filter((t) => !fix.tests.some((ft) => rel(ft) === t));
  // Removing the fix's test removes the whole FILE, which on a project with
  // few, large test files takes pre-existing tests with it — tests that did
  // exist before the fix and might have caught the bug. When nothing is left,
  // the suite this measurement needed no longer exists, so nothing can be
  // concluded. That is `unverifiable`, not `nocover`: `nocover` is a finding
  // about the project ("no test exercises this"), and counting it as a miss
  // would charge the project for evidence the method itself destroyed.
  if (all.length === 0) {
    return { ...base, faultClass, verdict: 'unverifiable', reason: 'the-fix-shipped-the-only-test-file', ranTests: 0, runs: [{ outcome: 'error', durationMs: 0 }] };
  }
  // A target's language decides how its importers are found, exactly as
  // `discoverDefendersDetailed` decides it. Resolving a `.py` target with the
  // JavaScript resolver matches nothing — `IMPORT_RE` wants a quoted
  // specifier and `from pkg.mod import x` has none — so `related` was always
  // empty for Python and EVERY verdict was `nocover`, however good the suite.
  const related = [];
  const indeterminate = [];
  for (const test of all) {
    let matched = false;
    for (const sf of fix.source) {
      const target = rel(sf);
      if (isPython(target)) {
        matched ||= test.endsWith('.py') && pyFileImports(iso.projectDir, join(iso.projectDir, test), target, test);
        continue;
      }
      if (test.endsWith('.py')) continue;
      const relation = fileImportRelation(iso.projectDir, join(iso.projectDir, test), target);
      if (relation.status === 'matched') matched = true;
      else if (relation.status === 'indeterminate') indeterminate.push({ test, target, reason: relation.reason });
    }
    if (matched) related.push(test);
  }
  if (indeterminate.length > 0) {
    return { ...base, faultClass, verdict: 'unverifiable', reason: 'defender-discovery-indeterminate', ranTests: 0, runs: [{ outcome: 'error', durationMs: 0 }] };
  }
  if (related.length === 0) {
    return { ...base, faultClass, verdict: 'nocover', reason: 'no-test-imports-the-reverted-source', ranTests: 0, runs: [{ outcome: 'error', durationMs: 0 }] };
  }

  const runs = [];
  for (let i = 0; i < confirmRuns; i++) {
    commandBudget?.assertOpen();
    onStage({ commit: fix.commit, i: index, n: total, stage: `run ${i + 1}/${confirmRuns}` });
    let res;
    if (commandTemplate) {
      // A custom command is one explicit execution boundary. Preserve that
      // contract exactly; TestGuard cannot infer several native engines from
      // an opaque user command.
      res = await runner.run({ projectDir: iso.projectDir, sourceDir: projectDir, python, files: related, budgetMs: commandBudget?.runBudget(budgetMs) ?? budgetMs, commandTemplate, reportFormat, workers, serial });
    } else {
      const parts = [];
      for (const [configuredRunner, files] of partitionReplayDefenders(related, runner, universe)) {
        commandBudget?.assertOpen();
        parts.push(await configuredRunner.run({ projectDir: iso.projectDir, sourceDir: projectDir, python, files, budgetMs: commandBudget?.runBudget(budgetMs) ?? budgetMs, workers, serial, projects: universe.projectsOf?.(configuredRunner) }));
        commandBudget?.assertOpen();
      }
      res = mergeRuns(parts);
    }
    commandBudget?.assertOpen();
    runs.push(res.run);
    // A suite that cannot load says nothing about the bug.
    if (res.run.outcome === 'error') return { ...base, faultClass, verdict: 'unverifiable', reason: 'suite-failed-to-load', ranTests: related.length, runs };
  }

  return { ...base, faultClass, ...classifyReplay(runs), ranTests: related.length, runs };
}

/**
 * Runs in, verdict out. Pure, so every branch is unit-testable — the same
 * discipline as the probe's `classify()`, for the same reason.
 *
 * The ordering matters. A flaky failure reads as "the suite detected it", so
 * flakiness biases this metric OPTIMISTICALLY and hides exactly the blind
 * spots the replay exists to find: mixed runs are never `caught`.
 */
export function classifyReplay(runs) {
  const isCatch = isKillRun;
  if (runs.length === 0) return { verdict: 'unverifiable', reason: 'no-runs' };
  if (runs.some((r) => r.outcome === 'error')) return { verdict: 'unverifiable', reason: 'suite-failed-to-load' };
  if (runs.every(isCatch)) return { verdict: 'caught' };
  if (runs.every((r) => r.outcome === 'pass')) return { verdict: 'blind' };
  if (runs.some((r) => r.outcome === 'timeout')) return { verdict: 'unverifiable', reason: 'timed-out' };
  // A failure that is not an assertion failure is not detection either.
  if (runs.every((r) => r.outcome === 'fail') && !runs.every(isCatch)) return { verdict: 'unverifiable', reason: 'failed-without-an-assertion' };
  return { verdict: 'flaky', reason: 'runs-disagreed' };
}

/**
 * Wilson score interval at 4 dp — the reason a label carries n rather than a
 * vibe. Computed by the spec's single implementation, which the validator
 * recomputes with: an emitter and a validator with separate arithmetic can
 * drift, and did (see `spec/lib/wilson.mjs`).
 */
export function wilson(positives, n, z = 1.96) {
  if (n === 0) return { p: null, ci: [0, 1] };
  const [lo, hi] = wilsonInterval(positives, n, z);
  return { p: roundTo(positives / n, 4), ci: [roundTo(lo, 4), roundTo(hi, 4)] };
}

/**
 * Replay verdicts that are measurements of the suite. `caught` is a hit.
 * `blind` is a miss. `nocover` is also a miss — the worst kind, no test even
 * imported the broken file — and it counts as one: excluding it would score a
 * project with no tests for a subsystem BETTER than one with weak tests,
 * because its worst outcomes would leave the denominator before the ratio is
 * taken. Stryker and PIT count no-coverage mutants against the headline score
 * for the same reason. `flaky` and `unverifiable` are failed measurements
 * and enter neither side.
 */
export const MEASURED_VERDICTS = Object.freeze(['caught', 'blind', 'nocover']);

/**
 * Which replayed commits are ESCAPED BUGS, as opposed to merely commits that
 * changed source and a test together.
 *
 * Selection stays broad on purpose — findFixCommits' pairing rule is the only
 * thing that can be evaluated without reading a subject line, and replaying a
 * feature still says something about the suite. But `p` is
 * P(the suite misses it | a BUG of this class escapes), and a reverted feature
 * is not a bug that escaped. A field report measured a 100% miss rate over
 * twelve commits of which five were `feat:` and one was a commit whose whole
 * purpose was adding a test; the finding survived the correction, and the
 * number should have been stated over the four `fix:` commits that carried it.
 *
 * So the corpus narrows where the repository gives us the evidence to narrow
 * it, and the document records which rule ran — two calibrations computed
 * under different rules must never be comparable by accident.
 */
const CONVENTIONAL = /^([a-z]+)(?:\([^)]*\))?!?:\s/;
const BUG_TYPES = new Set(['fix', 'revert']);

/** The conventional-commits type of a subject (`fix(scope)!: …` → `fix`), or null. */
export const commitType = (subject) => CONVENTIONAL.exec(subject ?? '')?.[1] ?? null;

/**
 * The corpus `p` is computed over, and the rule that chose it.
 *
 * `conventional-fix` when a majority of the replayed subjects carry a
 * conventional type — then, and only then, a missing `fix:` prefix means "not
 * a bug" rather than "this project does not label its commits". Detection reads
 * the replayed records rather than the range, so the rule is a property of the
 * corpus the number is computed from and cannot drift between two readings of
 * the same document.
 *
 * A conventional repository with no `fix:` in range yields an EMPTY corpus, not
 * a fallback to counting features as bugs: n=0 makes `p` null and says to widen
 * the range, which is the honest answer. Silently counting a feature would be
 * the bug this function exists to remove.
 */
export function selectCorpus(records) {
  const measured = records.filter((r) => MEASURED_VERDICTS.includes(r.verdict));
  const byType = {};
  for (const r of measured) byType[commitType(r.subject) ?? 'untyped'] = (byType[commitType(r.subject) ?? 'untyped'] ?? 0) + 1;
  const typed = measured.filter((r) => commitType(r.subject)).length;
  const rule = measured.length && typed * 2 > measured.length ? 'conventional-fix' : 'source-and-test';
  const corpus = rule === 'conventional-fix' ? measured.filter((r) => BUG_TYPES.has(commitType(r.subject))) : measured;
  return { rule, corpus, measured, byType };
}

/**
 * Calibration from a replay document: per fault class, the share of real
 * escaped bugs of that shape the suite failed to catch.
 *
 * `p` is P(the suite misses it | a bug of this class escapes) — a miss rate,
 * so a HIGH number is bad. It is the number that turns an uninterpretable
 * mutation score into a statement with a sample size. `positives` counts the
 * misses; see MEASURED_VERDICTS for which verdicts are measurements at all
 * and why `nocover` is a miss rather than an exclusion.
 */
export function calibrationFrom(replayDoc, { confidence = 0.95, computedAt = new Date().toISOString(), toolVersion } = {}) {
  const { rule, corpus, measured, byType } = selectCorpus(replayDoc.records);
  const buckets = {};
  for (const r of corpus) {
    const key = r.faultClass ?? 'other';
    buckets[key] ??= { n: 0, positives: 0, breakdown: {} };
    buckets[key].n += 1;
    buckets[key].breakdown[r.verdict] = (buckets[key].breakdown[r.verdict] ?? 0) + 1;
    // Anything measured that was not caught is a miss — blind and nocover alike.
    if (r.verdict !== 'caught') buckets[key].positives += 1;
  }
  for (const [k, b] of Object.entries(buckets)) buckets[k] = { ...b, ...wilson(b.positives, b.n) };
  return {
    schemaVersion: 1,
    tool: { name: 'testguard', version: toolVersion ?? replayDoc.tool.version },
    computedAt,
    method: 'wilson',
    confidence,
    // What p is the probability of. Without it the document is unattributed
    // and a consumer may quote nothing from it — see GATE-SEMANTICS.
    measures: 'escape-missed',
    bucketBy: 'faultClass',
    source: {
      kind: 'bug-replay',
      ref: replayDoc.run.range,
      // The ground truth is this repository's own history, which `ref` names,
      // so there is no external corpus to list. The caveat is the sentence a
      // consumer shows beside any number it quotes from here.
      caveat: rule === 'conventional-fix'
        ? `measured on the ${corpus.length} fix:/revert: commit${corpus.length === 1 ? '' : 's'} in this range, of ${measured.length} replayed: every one is a bug that escaped, so a first run is expected to be high — the number to move is this one, over time`
        : 'measured on this repository\'s own fix history: every replayed bug is one that escaped, so a first run is expected to be high — the number to move is this one, over time',
      // `detail` is the spec's unconstrained provenance slot. What p was
      // computed over belongs here rather than in prose: without it a
      // conventional-fix calibration and a source-and-test one carry the same
      // shape and the same `measures`, and a consumer would merge or compare
      // them with nothing to say they are different populations.
      detail: { candidateRule: rule, replayed: measured.length, selected: corpus.length, byType },
    },
    buckets,
  };
}

export function renderReplay(doc) {
  const by = {};
  for (const r of doc.records) by[r.verdict] = (by[r.verdict] ?? 0) + 1;
  const lines = [];
  for (const r of doc.records) {
    if (r.verdict === 'caught') continue;
    lines.push(`${r.verdict.toUpperCase().padEnd(13)} ${r.commit.slice(0, 9)} ${(r.faultClass ?? 'other').padEnd(20)} ${r.ranTests ?? 0} test${r.ranTests === 1 ? '' : 's'} ran  ${r.subject ?? ''}${r.reason ? `  [${r.reason}]` : ''}`);
  }
  const order = ['blind', 'nocover', 'flaky', 'unverifiable', 'caught'];
  lines.push('');
  lines.push(`${doc.records.length} commit${doc.records.length === 1 ? '' : 's'} replayed from ${doc.run.candidates} candidate${doc.run.candidates === 1 ? '' : 's'}` +
    (doc.run.duplicates ? ` (${doc.run.duplicates} dropped as the same patch)` : '') + ': ' +
    order.filter((v) => by[v]).map((v) => `${by[v]} ${v}`).join(', ') + '.');
  // The headline is the calibrated corpus, not everything replayed: a reverted
  // feature is not an escaped bug. Both numbers are printed, because the reader
  // who wants to check the narrowing has to be able to see what it dropped.
  const { rule, corpus, measured, byType } = selectCorpus(doc.records);
  const rate = (rs) => {
    const missed = rs.filter((r) => r.verdict !== 'caught').length;
    return { missed, n: rs.length, pct: rs.length ? ((missed / rs.length) * 100).toFixed(0) : null };
  };
  const types = Object.entries(byType).sort((a, b) => b[1] - a[1]).map(([t, n]) => `${t} ${n}`).join(', ');
  const all = rate(measured);

  if (rule === 'conventional-fix' && corpus.length === 0) {
    lines.push(`No fix:/revert: commits among the ${measured.length} replayed (${types}) — nothing to calibrate from. Widen the range.`);
    lines.push('This project labels its commits, so a commit without a fix:/revert: prefix is read as "not a bug" rather than "unlabelled". Every measurable commit here is a feature or a chore.');
    return lines.join('\n');
  }

  const c = rate(corpus);
  const blind = corpus.filter((r) => r.verdict === 'blind').length;
  const nocover = corpus.filter((r) => r.verdict === 'nocover').length;
  const noun = rule === 'conventional-fix' ? 'escaped bug' : 'measurable bug';
  if (c.n) lines.push(`${c.missed} of ${c.n} ${noun}${c.n === 1 ? ' was' : 's were'} invisible to the suite (${blind} blind, ${nocover} with no test at all) — the escaped-bug miss rate is ${c.pct}%.`);
  if (rule === 'conventional-fix') {
    lines.push(`  corpus: the ${corpus.length} fix:/revert: commit${corpus.length === 1 ? '' : 's'} of ${measured.length} measurable (${types}).`);
    if (measured.length > corpus.length) lines.push(`  over all ${all.n} — features and chores included, which are not escaped bugs — it is ${all.missed} of ${all.n}, ${all.pct}%.`);
  } else if (c.n) {
    lines.push(`  corpus: all ${measured.length} commits that changed source and a test together (${types}); this project's subjects are not conventional-commits, so a bug fix cannot be told from a feature here.`);
  }
  lines.push('A bug that reached production is by construction one the suite missed, so a high rate is expected on a first run. The number to move is this one, over time.');
  return lines.join('\n');
}
