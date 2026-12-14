import { existsSync, realpathSync, lstatSync } from 'node:fs';
import { join, relative, resolve, dirname } from 'node:path';
import { git, repoRoot, headSha, GitError } from '../git.mjs';
import { loadClaims, defaultClaimsPath, ClaimsError } from '../claims/load.mjs';
import { readSpecDoc } from '../evidence/writer.mjs';
import { resolveDefenders } from '../probe/runners/shared.mjs';
import { discoverDefenders } from '../probe/discover.mjs';
import { defenderSelection } from '../probe/attribution.mjs';
import { IS_PY_TEST } from '../probe/pyimports.mjs';
import { globToRegExp, createInventory, inventoryChanged, InventoryError } from '../util/glob.mjs';
import { SOURCE_EXT, KNOWN_SOURCE, BUILD_SOURCE, unsupportedLanguage, sourceClassifier, languageName, tallyLanguages, describeLanguages } from './languages.mjs';

/**
 * Claim coverage of a change.
 *
 * `probe` answers "do the tests defend the claims that exist?". This answers
 * the question every field report so far turned on: "does the code I just
 * changed have any claim at all?". A repository with ten old claims and one
 * new, unclaimed feature exits 0 forever under `probe`; under `gate` the
 * delta is measured, file by file, and an uncovered file is a finding.
 *
 * The unit is the file, on purpose: a fault anchors to a file, so the file is
 * the smallest unit the rest of the contract already understands.
 */

export { SOURCE_EXT, KNOWN_SOURCE, BUILD_SOURCE, unsupportedLanguage, sourceClassifier, languageName, tallyLanguages, describeLanguages };

const TEST_RE = /\.(test|spec)\.[cm]?[jt]sx?$/;
// JUnit layout: anything under `src/test/java|kotlin`, or the class names the
// build tools collect by default (`FooTest`, `FooTests`, `FooTestCase`, `TestFoo`).
const JVM_TEST = /(^|\/)src\/test\/(?:java|kotlin)\/|(?:Tests?|TestCase)\.(?:java|kt)$|(^|\/)Test[A-Z]\w*\.(?:java|kt)$/;
// Python names tests by file, not by a dotted suffix: `test_foo.py`, `foo_test.py`.
export const isTestFile = (f) => TEST_RE.test(f) || IS_PY_TEST.test(f) || JVM_TEST.test(f);

/** Files that are source by extension but never carry claims. Printed by --explain. */
export const DEFAULT_EXCLUDES = Object.freeze([
  '**/*.d.ts',
  '**/*.config.*',
  '**/*.stories.*',
  '**/*.generated.*',
  '**/fixtures/**',
  '**/__fixtures__/**',
  '**/__mocks__/**',
  '**/__snapshots__/**',
  '.testguard/**',
]);
const DEFAULT_EXCLUDE_RES = DEFAULT_EXCLUDES.map(globToRegExp);

/**
 * What `gate --explain` prints, built from the two lists the gate itself
 * applies. A hand-written copy of the extension list omitted `.py` for as long
 * as the gate had treated Python as source.
 */
export const explainExclusions = () => [
  'Files that are source by extension but never carry claims (excluded by default; add more with --exclude <glob>):',
  ...DEFAULT_EXCLUDES.map((g) => `  ${g}`),
  `Non-source files (anything but ${[...SOURCE_EXT].join(' ')}, and ${BUILD_SOURCE.map((l) => l.name).join(' and ')} under a pom.xml or Gradle build file) are excluded before these patterns apply.`,
  `Source in a language TestGuard cannot probe yet (${[...KNOWN_SOURCE, ...BUILD_SOURCE].map((l) => l.name).join(', ')}; ${BUILD_SOURCE.map((l) => l.name).join(' and ')} only without a build file) is reported as \`unsupported-language\`, never as non-source; --strict fails on it unless an ignore entry excuses it.`,
];

/** Whether a source-shaped path is outside TestGuard's claimable module surface. */
export const isDefaultExcluded = (file) => DEFAULT_EXCLUDE_RES.some((re) => re.test(file));

export const defaultIgnorePath = (projectDir) => join(projectDir, 'testguard.ignore.json');

/** Cache validated descendant boundaries for one measurement, never across runs. */
export function nestedProjectResolver(projectDir) {
  const root = realpathSync(resolve(projectDir));
  const markers = new Map();
  return (file) => {
    const parts = file.split('/').slice(0, -1);
    for (let i = 1; i <= parts.length; i++) {
      const project = parts.slice(0, i).join('/');
      if (!markers.has(project)) {
        const marker = join(root, project, 'testguard.claims.json');
        let stat;
        try { stat = lstatSync(marker); }
        catch (error) {
          if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw new ClaimsError(`cannot inspect nested claims file ${marker}: ${error.message}`);
        }
        if (stat) {
          if (!stat.isFile() || stat.isSymbolicLink() || realpathSync(marker) !== marker) throw new ClaimsError(`nested claims file must be a regular file without symlink traversal: ${marker}`);
          loadClaims(marker);
        }
        markers.set(project, Boolean(stat));
      }
      if (markers.get(project)) return project;
    }
    return null;
  };
}

/**
 * The reference the change is measured against. Environment overrides and CI
 * bases are handled here; local Git discovery is separate because it needs a
 * project directory and must distinguish a base branch from a feature branch's
 * same-name tracking ref.
 */
export function detectChangedRef(env = process.env) {
  if (env.TESTGUARD_CHANGED_REF) return { ref: env.TESTGUARD_CHANGED_REF, from: 'TESTGUARD_CHANGED_REF' };
  // GitHub Actions, pull_request events.
  if (env.GITHUB_BASE_REF) return { ref: `origin/${env.GITHUB_BASE_REF}`, from: 'GITHUB_BASE_REF' };
  // GitLab merge request pipelines. The diff base sha is exact and needs no
  // remote-tracking ref; the target branch name is the fallback (it needs
  // `git fetch origin <branch>` or GIT_DEPTH: 0 on the job).
  const sha = env.CI_MERGE_REQUEST_DIFF_BASE_SHA;
  if (sha && /^[0-9a-f]{7,40}$/i.test(sha) && !/^0+$/.test(sha)) return { ref: sha, from: 'CI_MERGE_REQUEST_DIFF_BASE_SHA' };
  if (env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME) return { ref: `origin/${env.CI_MERGE_REQUEST_TARGET_BRANCH_NAME}`, from: 'CI_MERGE_REQUEST_TARGET_BRANCH_NAME' };
  return null;
}

const tryGit = (args, cwd) => {
  try {
    return git(args, cwd) || null;
  } catch {
    return null;
  }
};

/**
 * Infer a local change base only when Git records enough intent to do so
 * without turning an empty feature-branch tracking diff into a false pass.
 *
 * The configured upstream selects the remote whose symbolic HEAD we inspect.
 * Without one, exactly one remote HEAD is unambiguous. A branch never compares
 * against that remote's same-named branch: on the default branch that asks no
 * useful question, and on a feature branch its tracking ref may already contain
 * the entire change. An upstream is a safe fallback only when its branch name
 * differs from the local branch name (for example topic -> origin/main).
 */
export function detectLocalChangedRef(projectDir) {
  if (!projectDir) return null;
  const root = tryGit(['rev-parse', '--show-toplevel'], projectDir);
  if (!root) return null;
  const branch = tryGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], root);
  if (!branch) return null;

  const tracking = tryGit(['for-each-ref', '--format=%(upstream:short)%00%(upstream:remotename)', `refs/heads/${branch}`], root);
  const [upstream, upstreamRemote] = tracking?.split('\0') ?? [];
  let remote = upstreamRemote && upstreamRemote !== '.' ? upstreamRemote : null;

  const remoteHeads = (tryGit(['for-each-ref', '--format=%(refname)', 'refs/remotes'], root) ?? '')
    .split('\n')
    .filter((ref) => ref.endsWith('/HEAD'));
  if (!remote && remoteHeads.length === 1) remote = remoteHeads[0].slice('refs/remotes/'.length, -'/HEAD'.length);

  const defaultRef = remote
    ? tryGit(['symbolic-ref', '--quiet', '--short', `refs/remotes/${remote}/HEAD`], root)
    : null;
  if (defaultRef && headSha(root, defaultRef) && defaultRef !== `${remote}/${branch}`) return { ref: defaultRef, from: 'remote default branch' };
  if (upstream && headSha(root, upstream) && upstream !== `${upstreamRemote}/${branch}`) return { ref: upstream, from: 'branch upstream' };
  return null;
}

/**
 * Resolve the reference a command should measure against, and whether it may
 * be dropped on failure. An explicit `--changed` is the user's word: if it
 * does not resolve, that is an error. An automatically detected reference is
 * a convenience: if it does not resolve (shallow clone, stale local metadata,
 * or a temp directory) the command says so on stderr and continues without a
 * change measurement, because `status` and `brief` must keep working everywhere.
 */
export function resolveChangedRef({ explicit, env = process.env, projectDir } = {}) {
  if (explicit) return { ref: explicit, from: '--changed', required: true };
  const d = detectChangedRef(env);
  if (d) return { ...d, required: false };
  const local = detectLocalChangedRef(projectDir);
  return local ? { ...local, required: false } : null;
}

/**
 * `probe --changed auto` (#270): the base a pre-push hook or a CI job should
 * compare against, found offline. The CI variables and the safe local default
 * of `resolveChangedRef` first; then, where those find nothing — the default
 * branch itself, or a branch whose upstream has its own name — the branch's
 * own upstream, which holds exactly what was already pushed, so the change is
 * the commits about to be pushed. Null when nothing resolves; the caller then
 * probes everything, which can only be more than the change needs.
 */
export function resolveAutoChangedRef({ env = process.env, projectDir } = {}) {
  const detected = resolveChangedRef({ env, projectDir });
  if (detected) return detected;
  if (!projectDir) return null;
  const root = tryGit(['rev-parse', '--show-toplevel'], projectDir);
  if (!root) return null;
  const upstream = tryGit(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], root);
  if (upstream && headSha(root, upstream)) return { ref: upstream, from: 'branch upstream (the commits not pushed yet)', required: false };
  return null;
}

/**
 * Run `compute(ref)` for a resolved reference. A required reference propagates
 * its error; a detected one that fails yields `undefined` after `warn(message)`.
 */
export function withChangedRef(resolved, compute, warn = () => {}) {
  if (!resolved) return compute(undefined);
  try {
    return compute(resolved.ref);
  } catch (e) {
    if (resolved.required || !(e instanceof GitError)) throw e;
    warn(`change coverage skipped: ${resolved.ref} (from ${resolved.from}) does not resolve here — ${e.message.split('. ')[0]}. Pass --changed <ref> to make this an error.`);
    return compute(undefined);
  }
}

/**
 * Files changed since the merge-base of `ref` and HEAD, repo-root-relative,
 * deletions dropped. With `includeDirty` the working tree (tracked edits,
 * staged or not, plus untracked non-ignored files) is compared instead of HEAD.
 */
export function changedFiles({ root, ref, includeDirty = false }) {
  if (String(ref).startsWith('-')) throw new GitError(`cannot resolve --changed ${ref}: ref cannot start with -`);
  let base;
  try {
    base = git(['merge-base', '--end-of-options', ref, 'HEAD'], root);
  } catch (e) {
    throw new GitError(`cannot resolve --changed ${ref}: ${e.message.split('\n').pop()}. In CI the base must be present locally: GitHub Actions — actions/checkout with fetch-depth: 0; GitLab — GIT_DEPTH: 0 or \`git fetch origin <target branch>\` before the job (merge request pipelines also provide CI_MERGE_REQUEST_DIFF_BASE_SHA, which needs no fetch).`);
  }
  const head = headSha(root);
  const out = new Set(git(['diff', '--name-only', '--diff-filter=d', '-z', base, ...(includeDirty ? [] : ['HEAD'])], root).split('\0').filter(Boolean));
  if (includeDirty) for (const f of git(['ls-files', '--others', '--exclude-standard', '-z'], root).split('\0').filter(Boolean)) out.add(f);
  return { base, head, files: [...out].sort() };
}

const isExpired = (entry, now) => Boolean(entry.expires) && new Date(entry.expires).getTime() <= now.getTime();

/**
 * The claim to attach to, if any: one whose fault files live in the same
 * directory as the changed file. A claim that merely shares `src/` is not
 * "nearest", it is noise, and a wrong `--claim` hint is worse than none.
 */
function nearestClaim(file, faultFiles) {
  const dir = dirname(file);
  for (const [ff, ids] of faultFiles) if (dirname(ff) === dir) return ids[0];
  return null;
}

/**
 * Compute the gate for one change. Pure apart from reading the repository,
 * the claims file and the ignore file; the caller decides what to print and
 * what to write.
 */
export function computeChangedGate({ projectDir, ref, includeDirty = false, exclude = [], strict = false, now = new Date(), toolVersion = '0.0.0', generatedAt = now.toISOString(), claimsPath, ignorePath }) {
  projectDir = realpathSync(resolve(projectDir));
  const root = repoRoot(projectDir);
  const relProject = relative(root, projectDir).split('\\').join('/');
  const { base, head, files } = changedFiles({ root, ref, includeDirty });

  // Repo-root paths → project paths; a change outside the project directory is not this project's change.
  const changed = [];
  for (const f of files) {
    if (!relProject) { changed.push(f); continue; }
    if (f.startsWith(relProject + '/')) changed.push(f.slice(relProject.length + 1));
  }

  const cPath = claimsPath ?? defaultClaimsPath(projectDir);
  const claims = existsSync(cPath) ? loadClaims(cPath) : { claims: [] };
  const iPath = ignorePath ?? defaultIgnorePath(projectDir);
  const ignore = existsSync(iPath) ? readSpecDoc('ignore', iPath) : { entries: [] };

  // Coverage index: which files carry a fault, which test files defend a claim.
  const faultFiles = new Map(); // file → claimIds
  const defenderFiles = new Map(); // test file → claimIds
  // One walk serves every resolution of this command (#231). Resolving once per fault walked the repository
  // thousands of times. Same declared lists and same discovery targets give the same answer over one snapshot,
  // so each is computed once.
  const inventory = createInventory(projectDir);
  const declaredMemo = new Map(); // JSON of the declared list → files
  const discoveredMemo = new Map(); // fault file → files
  const resolveOnce = (requested) => {
    const key = JSON.stringify(requested);
    if (!declaredMemo.has(key)) declaredMemo.set(key, resolveDefenders(projectDir, requested, inventory));
    return declaredMemo.get(key);
  };
  const discoverOnce = (file) => {
    if (!discoveredMemo.has(file)) discoveredMemo.set(file, discoverDefenders(projectDir, file, undefined, inventory));
    return discoveredMemo.get(file);
  };
  for (const c of claims.claims) {
    for (const f of c.faults) faultFiles.set(f.file, [...new Set([...(faultFiles.get(f.file) ?? []), c.id])]);
    const defenders = [...new Set(c.faults.flatMap((f) => {
      const { requested } = defenderSelection(c, f);
      return requested.length ? resolveOnce(requested) : discoverOnce(f.file);
    }))];
    for (const d of defenders) defenderFiles.set(d, [...new Set([...(defenderFiles.get(d) ?? []), c.id])]);
  }
  // A file that appeared or vanished while the index was built means some resolutions saw one tree and some another.
  // Refuse rather than report a coverage the repository never had.
  if (inventoryChanged(inventory)) throw new InventoryError('the repository changed while the gate was resolving defenders; run the gate again on a settled tree');

  const pathEntries = ignore.entries.filter((e) => e.kind === 'path').map((e) => ({ entry: e, re: globToRegExp(e.pattern), expired: isExpired(e, now), files: [] }));
  const userExcludes = exclude.map((g) => ({ glob: g, re: globToRegExp(g) }));
  const defaultExcludes = DEFAULT_EXCLUDES.map((g, i) => ({ glob: g, re: DEFAULT_EXCLUDE_RES[i] }));

  const excluded = [];
  const covered = [];
  const uncovered = [];
  const nested = new Map();
  const ownerOf = nestedProjectResolver(projectDir);
  const sources = sourceClassifier(projectDir);
  for (const file of changed) {
    const owner = ownerOf(file);
    if (owner) {
      if (!nested.has(owner)) nested.set(owner, []);
      nested.get(owner).push(file);
      continue;
    }
    const gap = sources.unsupported(file);
    if (!gap && !sources.probeable(file)) { excluded.push({ file, by: 'non-source' }); continue; }
    const ux = userExcludes.find((x) => x.re.test(file));
    if (ux) { excluded.push({ file, by: `exclude:${ux.glob}` }); continue; }
    const dx = defaultExcludes.find((x) => x.re.test(file));
    if (dx) { excluded.push({ file, by: `default:${dx.glob}` }); continue; }
    if (gap) {
      // Known source the tool cannot read. An unexpired ignore entry can excuse
      // it like any unclaimed file; nothing else can, and it is never evaluated.
      const excuse = pathEntries.find((p) => !p.expired && p.re.test(file));
      if (excuse) { excuse.files.push(file); covered.push({ file, by: 'ignore', pattern: excuse.entry.pattern }); continue; }
      for (const p of pathEntries) if (p.expired && p.re.test(file)) p.files.push(file);
      excluded.push({ file, by: 'unsupported-language', language: gap.id });
      continue;
    }

    const isTest = isTestFile(file);
    if (faultFiles.has(file)) { covered.push({ file, by: 'fault', claimIds: faultFiles.get(file) }); continue; }
    if (isTest && defenderFiles.has(file)) { covered.push({ file, by: 'defender', claimIds: defenderFiles.get(file) }); continue; }
    const active = pathEntries.find((p) => !p.expired && p.re.test(file));
    if (active) { active.files.push(file); covered.push({ file, by: 'ignore', pattern: active.entry.pattern }); continue; }
    for (const p of pathEntries) if (p.expired && p.re.test(file)) p.files.push(file);

    // Uncovered. Point at a same-directory claim so the author knows where to attach.
    const nearest = nearestClaim(file, faultFiles);
    const item = {
      file,
      kind: isTest ? 'test' : 'source',
      ...(nearest ? { nearestClaimId: nearest } : {}),
      suggestion: isTest
        ? `add ${file} to the defendedBy of the claim it defends${nearest ? ` (nearest: ${nearest})` : ''}, or state a new claim for what it asserts`
        : `testguard scaffold ${file}${nearest ? ` --claim ${nearest}` : ''}`,
    };
    uncovered.push(item);
  }

  const evaluated = covered.length + uncovered.length;
  const reliedOn = pathEntries.filter((p) => !p.expired && p.files.length).map((p) => ({ pattern: p.entry.pattern, reason: p.entry.reason, ...(p.entry.expires ? { expires: p.entry.expires } : {}), files: p.files }));
  const expired = pathEntries.filter((p) => p.expired && p.files.length).map((p) => ({ pattern: p.entry.pattern, reason: p.entry.reason, expires: p.entry.expires, files: p.files }));
  const hasGap = excluded.some((x) => x.by === 'unsupported-language');
  const exitCode = uncovered.length > 0 ? 1 : strict && changed.length > 0 && (evaluated === 0 || hasGap) ? 1 : 0;

  return {
    schemaVersion: 1,
    tool: { name: 'testguard', version: toolVersion },
    generatedAt,
    ref,
    base,
    head,
    includeDirty,
    strict,
    changed: changed.length,
    evaluated,
    excluded,
    ...(nested.size ? { nested: [...nested].map(([project, files]) => ({ project, files })) } : {}),
    covered,
    uncovered,
    reliedOn,
    expired,
    exitCode,
  };
}

/** The unsupported-language tally of a gate document's excluded list. */
export const unsupportedTally = (excluded) => tallyLanguages(excluded.filter((x) => x.by === 'unsupported-language').map((x) => x.language));

export function renderGate(doc) {
  const lines = [];
  const where = doc.includeDirty ? 'working tree' : `HEAD ${doc.head.slice(0, 7)}`;
  lines.push(`gate: ${doc.changed} file${doc.changed === 1 ? '' : 's'} changed since ${doc.ref} (merge-base ${doc.base.slice(0, 7)}) in the ${where}; ${doc.evaluated} evaluated, ${doc.excluded.length} excluded, ${doc.covered.length} covered, ${doc.uncovered.length} uncovered`);
  for (const u of doc.uncovered) lines.push(`UNCLAIMED  ${u.file}  (${u.kind}${u.nearestClaimId ? `, nearest claim ${u.nearestClaimId}` : ''})\n           → ${u.suggestion}`);
  for (const r of doc.reliedOn) lines.push(`excused    ${r.files.join(', ')}  by ignore "${r.pattern}": ${r.reason}${r.expires ? ` (expires ${r.expires})` : ''}`);
  for (const e of doc.expired) lines.push(`EXPIRED    ignore "${e.pattern}" (expired ${e.expires}) no longer excuses ${e.files.join(', ')}`);
  for (const n of doc.nested ?? []) lines.push(`delegated  ${n.files.length} file(s) belong to the TestGuard project at ${n.project}/; run testguard gate ${n.project} --changed ${doc.ref}${doc.includeDirty ? ' --include-dirty' : ''}; child coverage has not been evaluated here`);
  if (doc.changed > 0 && doc.evaluated === 0) lines.push(`note: every changed file was excluded or delegated (${[...new Set(doc.excluded.map((x) => x.by))].join(', ')}); 0 evaluated${doc.strict ? ' — --strict makes this a failure' : ''}`);
  const gaps = unsupportedTally(doc.excluded);
  for (const [id, n] of Object.entries(gaps?.byLanguage ?? {})) {
    const name = languageName(id);
    lines.push(`UNSUPPORTED  ${n} ${name} file${n === 1 ? '' : 's'} changed; TestGuard cannot probe ${name} yet${doc.strict ? ' — --strict makes this a failure' : ''}`);
  }
  if (doc.changed === 0) lines.push(`no changes since ${doc.ref}; nothing to claim`);
  if (doc.uncovered.length === 0 && doc.exitCode === 0 && doc.evaluated > 0 && !gaps) lines.push('every changed source file carries a claim or an excusing ignore entry');
  return lines.join('\n');
}
