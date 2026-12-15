import { sha256 } from '../util/hash.mjs';
import { selectRunner, discoverRunnerManifest, OWNED_RUNNERS } from './runners/index.mjs';
import { createDiscoveryManifest, DiscoveryError } from './runners/discovery.mjs';
import { normalizeTestGlobs } from './test-globs.mjs';

/** The same adapter/configuration universe used by probing, never a file-glob guess. */
export function hashNativeTestUniverse(manifests) {
  const entries = [...manifests];
  if (!entries.length) throw new DiscoveryError('a native test universe requires runner manifests');
  if (!entries.some(([, manifest]) => manifest?.files?.length)) throw new DiscoveryError('a native test universe must contain test files');
  const names = new Set();
  const bound = entries.map(([runner, manifest]) => {
    if (!runner?.name || names.has(runner.name) || !manifest?.runner) throw new DiscoveryError('native universe runner identities must be unique');
    names.add(runner.name);
    const canonical = createDiscoveryManifest({ runner: manifest.runner.name, version: manifest.runner.version, files: manifest.files, configFiles: manifest.configFiles, source: manifest.source, projects: manifest.projects });
    if (canonical.testUniverseHash !== manifest.testUniverseHash || runner.name !== manifest.runner.name) throw new DiscoveryError('native universe manifest binding is inconsistent');
    return { runner: runner.name, hash: manifest.testUniverseHash };
  }).sort((a, b) => a.runner.localeCompare(b.runner));
  return sha256(JSON.stringify(bound));
}

/**
 * A custom `--runner-cmd` has no native listing, so its universe is the static
 * file set — and the command itself. The files alone cannot tell a broken
 * command from the fixed one, and a verdict measured by one is not an answer
 * from the other. The parsed argv is hashed, so reformatting whitespace is not
 * a change and the command text never appears in the evidence.
 *
 * The adapter (`--runner`, vitest under `auto`) is bound too: it reads the
 * command's report and chooses the negative control's edit, so another adapter
 * is another measurement even though the evidence names only the command.
 * So is the report format (`--report-format junit`, #329): a failure is read by another rule.
 *
 * The `--test-glob` patterns are bound as well (#332), sorted so the order
 * typed is not a change. A run without them hashes exactly as it did before
 * the option existed, so verdicts measured then stay reusable.
 */
export function hashCustomCommandUniverse(files, commandTemplate, adapter, testGlobs = [], reportFormat) {
  const globs = normalizeTestGlobs(testGlobs);
  // JUnit is part of the measurement (it decides what a failure is); the jest default is not written, so every earlier hash holds.
  return sha256(JSON.stringify({ schemaVersion: 3, source: 'custom-command-static', adapter, command: commandTemplate, files, ...(globs.length ? { testGlobs: globs } : {}), ...(reportFormat === 'junit' ? { reportFormat } : {}) }));
}

/** Shared owning-adapter collection; check failures retain existing probe semantics. */
export async function collectOwnedManifests(runner, primaryManifest, { projectDir, sourceDir, python, budgetMs, budgetFor, assertOpen = () => {}, reuse }) {
  const owned = OWNED_RUNNERS.filter((r) => r !== runner
    && !(r.name === 'python' && ['python', 'pytest', 'unittest'].includes(runner.name)));
  const settled = await Promise.allSettled(owned.map(async (r) => {
    const check = await r.check({ projectDir, sourceDir, python, budgetMs: budgetFor ? budgetFor() : budgetMs, budgetFor });
    assertOpen();
    if (!check.ok) return { r, check, manifest: undefined };
    // Each runner was checked for this tree above; a listing proven equal may stand in for the file listing only (#283).
    const manifest = reuse?.(r, check) ?? await discoverRunnerManifest(r, check, projectDir, budgetFor ? budgetFor() : budgetMs);
    assertOpen();
    return { r, check, manifest };
  }));
  const rejected = settled.find((s) => s.status === 'rejected');
  if (rejected) throw rejected.reason;
  const results = settled.map((s) => s.value);
  const ownedChecked = new Map();
  const manifests = new Map(primaryManifest ? [[runner, primaryManifest]] : []);
  for (const { r, check, manifest } of results) {
    ownedChecked.set(r, check);
    if (manifest) manifests.set(r, manifest);
  }
  return { owned, ownedChecked, manifests };
}

/** Fresh current-project collection for an explicitly requested policy boundary. */
export async function readNativeTestUniverse(options) {
  const selected = await selectRunner({ ...options, name: options.runnerName ?? 'auto' });
  options.assertOpen?.();
  if (selected.error) throw new DiscoveryError(selected.error);
  const collection = await collectOwnedManifests(selected.runner, selected.manifest, options);
  const identity = (name, version, source) => ({ name, version, ...(source ? { source } : {}) });
  const primaryRunner = identity(selected.engine ?? selected.runner.name, selected.version, selected.source);
  const runners = [primaryRunner, ...[...collection.ownedChecked].filter(([, check]) => check.ok).map(([runner, check]) => identity(check.engine ?? runner.name, check.version, check.source))];
  return { ...collection, primary: selected.runner, primaryRunner, runners, testUniverseHash: hashNativeTestUniverse(collection.manifests) };
}
