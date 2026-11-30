import { extname, join, relative } from 'node:path';
import { existsSync } from 'node:fs';
import { hashDiscoveryConfigs } from './runners/discovery.mjs';

/**
 * One test listing for the dirty-tree check and the scratch tree (#283).
 *
 * With something uncommitted the probe lists what the runner would collect twice: once in the user's tree, to
 * refuse a dirty defender, and once in the scratch tree, which is HEAD. On a large repository each listing loads
 * every test. The two are the same answer only when nothing that can change a listing differs between the trees,
 * so the first one stands for the second only when this module can prove that. Anything it cannot prove is
 * listed again, as before (rule 3: unsure rounds toward the slower, safer path).
 *
 * What can change a listing is the set of files, the configuration the runner reads, and which runner and
 * version run. The proof checks all three:
 *   - a dirty path that a listing names, or that is a configuration input, refuses reuse;
 *   - a dirty path that adds, removes or renames a file a runner could collect refuses reuse, because HEAD would
 *     list a different set (a modified file keeps its path, so it only refuses reuse when a listing could read
 *     its content: a test-named file, or one that holds in-source tests);
 *   - every file the listing names must exist in the scratch tree, which catches an ignored file that git status
 *     never shows;
 *   - the configuration inputs, hashed again in the scratch tree, must equal the recorded hashes;
 *   - the runner name, version and engine must be the same.
 */

/** Extensions a runner could collect as a test. A file with another extension cannot join or leave a default listing. */
export const COLLECTABLE_EXTENSIONS = Object.freeze(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx', '.py', '.java', '.kt', '.kts', '.groovy', '.scala']);

/** A modified file with this shape can be a test whose listing depends on what it holds (an empty Playwright file, a Python module). */
const TEST_SHAPED = /(^|\/)(__tests__|tests?|specs?|e2e)\/|[._-](test|spec)s?\.[^/]+$|(^|\/)test_[^/]*\.py$|(^|\/)conftest\.py$|\/src\/test\//i;
const IN_SOURCE_TESTS = /import\.meta\.vitest/;
/** At most this many modified files are read to look for in-source tests; more than that and listing again is cheaper than the proof. */
const MAX_CONTENT_CHECKS = 50;
const MAX_CONTENT_BYTES = 1024 * 1024;

const GIT_CHANGES_PATHS = /[?ADRCUT]/;

/**
 * The `git status --porcelain=v1 -z` records, as `{ status, path }`. A rename or copy carries the destination
 * in its own record and the source in the next one. The source of a rename is a path HEAD still has and the
 * working tree does not, so it is recorded as deleted.
 */
export function parseStatusRecords(raw) {
  const fields = raw.split('\0');
  const records = [];
  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i];
    if (!field) continue;
    const status = field.slice(0, 2);
    records.push({ status, path: field.slice(3) });
    if (/[RC]/.test(status) && fields[i + 1]) records.push({ status: status.includes('R') ? ' D' : status, path: fields[++i] });
  }
  return records;
}

/**
 * May the listings made in the working tree be kept for the scratch tree at all? Only in the normal mode: the
 * implicit HEAD, with neither an explicit ref (another commit) nor --ignore-dirty (a dirty tree accepted as is).
 */
export const mayKeepWorkingListings = ({ refExplicit, ignoreDirty }) => !refExplicit && !ignoreDirty;

const underProject = (root, projectDir, file) => relative(root, join(projectDir, file));

/**
 * Why `records` (the uncommitted paths) forbid reusing a listing made in the working tree, or null.
 * `entries` are the listings: `{ manifest }` each. `committed(path)` reads HEAD's copy of a file, or null.
 */
export function dirtyForbidsReuse({ records, entries, root, projectDir, read, committed }) {
  const listed = new Set();
  const configs = new Set();
  const extensions = new Set(COLLECTABLE_EXTENSIONS);
  for (const { manifest } of entries) {
    for (const file of manifest.files) { listed.add(underProject(root, projectDir, file)); extensions.add(extname(file).toLowerCase()); }
    for (const config of manifest.configFiles) {
      if (!config.path.startsWith('@module/')) configs.add(underProject(root, projectDir, config.path));
    }
  }
  let contentChecks = 0;
  for (const { status, path } of records) {
    if (listed.has(path)) return `${path} is uncommitted and a listing names it`;
    if (configs.has(path)) return `${path} is uncommitted and a listing depends on it`;
    if (/U/.test(status) || status === 'DD' || status === 'AA') return `${path} is in a merge conflict`;
    if (path.endsWith('/')) return `${path} is an untracked directory that may hold tests`;
    const ext = extname(path).toLowerCase();
    if (GIT_CHANGES_PATHS.test(status)) {
      // The file is new, gone or moved: HEAD lists another set of paths than the working tree does.
      if (!ext || extensions.has(ext)) return `${path} is added, removed or renamed and a runner could collect it`;
      continue;
    }
    // A modified file keeps its path. Only its content could change whether it is listed.
    if (TEST_SHAPED.test(path)) return `${path} is modified and shaped like a test, and a listing may read its content`;
    if (!COLLECTABLE_EXTENSIONS.includes(ext)) continue;
    if (++contentChecks > MAX_CONTENT_CHECKS) return `more than ${MAX_CONTENT_CHECKS} modified source files to check for in-source tests`;
    const now = read(path);
    const before = committed(path);
    if (now === null || before === null || IN_SOURCE_TESTS.test(now) || IN_SOURCE_TESTS.test(before)) return `${path} is modified and may hold in-source tests`;
  }
  return null;
}

/** The configuration paths a listing recorded that a hash can be asked for again (a dependency entry has no path of its own). */
const configCandidates = (manifest) => manifest.configFiles.map((config) => config.path).filter((path) => !path.startsWith('@module/'));

/** The listings made in the working tree that stand for the scratch tree at `scratchDir`: a Map from runner to its entry. */
export function reusableListings({ records, entries, root, projectDir, scratchDir, read, committed }) {
  const reusable = new Map();
  if (!entries.size) return reusable;
  if (dirtyForbidsReuse({ records, entries: [...entries.values()], root, projectDir, read, committed })) return reusable;
  for (const [runner, entry] of entries) {
    const { manifest } = entry;
    try {
      if (!manifest.files.every((file) => existsSync(join(scratchDir, file)))) continue;
      const again = hashDiscoveryConfigs(scratchDir, configCandidates(manifest));
      if (JSON.stringify(again) !== JSON.stringify(manifest.configFiles)) continue;
    } catch {
      continue; // a configuration that cannot be read again is not proven equal
    }
    reusable.set(runner, entry);
  }
  return reusable;
}

/** The form `selectRunner` and `collectOwnedManifests` ask: given a runner and its fresh check, the manifest that may stand for a listing, or undefined. */
export function reuseFrom(reusable) {
  return (runner, check) => {
    const entry = reusable.get(runner);
    if (!entry) return undefined;
    const { manifest } = entry;
    if (manifest.runner.name !== runner.name || manifest.runner.version !== check.version) return undefined;
    if ((entry.engine ?? null) !== (check.engine ?? null)) return undefined;
    return manifest;
  };
}

/** A file read that fails is `null`, never an empty string: an unreadable file is not proven free of in-source tests. */
export function fileReader(root, readFile) {
  return (path) => {
    try {
      const text = readFile(join(root, path));
      return text.length > MAX_CONTENT_BYTES ? null : text;
    } catch { return null; }
  };
}
