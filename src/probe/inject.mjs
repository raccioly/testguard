import { registerCleanup } from './runners/lifecycle.mjs';
import { PreconditionError } from './precondition-error.mjs';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';

// Every live mutation registers its restore here so a signal or crash can
// undo all of them before the process dies. Worktree mode makes this
// belt-and-braces; in-place mode depends on it.
const live = new Set();
let handlersInstalled = false;

function restoreAll() {
  for (const restore of [...live].reverse()) {
    try {
      restore();
    } catch {}
  }
  live.clear();
}

function installHandlers() {
  if (handlersInstalled) return;
  handlersInstalled = true;
  registerCleanup(restoreAll, { priority: 1 });
  process.on('uncaughtException', (err) => {
    restoreAll();
    throw err;
  });
  process.on('exit', restoreAll);
}

function countOccurrences(haystack, needle) {
  let n = 0;
  let i = 0;
  while ((i = haystack.indexOf(needle, i)) !== -1) {
    n++;
    i += needle.length;
  }
  return n;
}

/** Does the anchor hit exactly as declared? */
export function locate(source, fault) {
  const hits = countOccurrences(source, fault.find);
  const expected = fault.expectHits ?? 1;
  if (hits === 0) return { status: 'anchor-missing', hits, expected };
  if (hits !== expected) return { status: 'anchor-ambiguous', hits, expected };
  return { status: 'ok', hits, expected };
}

/** Replace the declared occurrence of `find`. Pure; assumes `locate` returned ok. */
export function mutate(source, fault) {
  const nth = fault.occurrence ?? 1;
  let idx = -1;
  for (let k = 0; k < nth; k++) {
    idx = source.indexOf(fault.find, k === 0 ? 0 : idx + fault.find.length);
    if (idx === -1) throw new RangeError(`occurrence ${nth} of anchor not found`);
  }
  return source.slice(0, idx) + fault.replace + source.slice(idx + fault.find.length);
}

/** Verify `path` does not escape `projectDir` via symlink. */
export function assertInsideProject(projectDir, file, path) {
  const realRoot = realpathSync(projectDir);
  if (!existsSync(path)) return path;
  const realTarget = realpathSync(path);
  if (realTarget !== realRoot && !realTarget.startsWith(realRoot.endsWith(sep) ? realRoot : realRoot + sep)) {
    throw new PreconditionError(`${file} resolves outside project directory via symlink`, 'path-outside-project');
  }
  return realTarget;
}

/**
 * Replace a file's contents on disk. Returns a handle whose `restore()` puts
 * the original back; restore is idempotent and also runs on process
 * exit/signal. `content` is the new text, or a function of the original.
 *
 * `inPlace` decides what a *missing* target means at restore time, and the two
 * modes are opposites. In worktree mode the mutation only ever existed inside a
 * scratch worktree that is discarded at the end of the run, so a target that has
 * vanished is already restored in every sense that matters — a parallel session
 * pruning its own leaked worktrees is enough to cause it, and throwing there
 * converts a harmless cleanup race into a probe that dies with no evidence at
 * all. In `--in-place` mode the same condition means the user's own file is
 * gone, and silence would be the worst possible answer.
 */
export function applyContent(projectDir, file, content, { inPlace = false } = {}) {
  installHandlers();
  const path = join(projectDir, file);
  assertInsideProject(projectDir, file, path);
  const original = readFileSync(path, 'utf8');

  let restored = false;
  const handle = { applied: true, restore: null };
  const restore = () => {
    if (restored) return;
    restored = true;
    live.delete(restore);
    try {
      writeFileSync(path, original);
    } catch (err) {
      // Only a target that is no longer there. A permission failure or a
      // directory where a file should be can still mean a mutated file left on
      // disk, and those must stay loud in either mode.
      if (inPlace || err.code !== 'ENOENT') throw err;
      handle.restoreSkipped = 'target-missing';
    }
  };
  handle.restore = restore;
  live.add(restore);
  writeFileSync(path, typeof content === 'function' ? content(original) : content);
  return handle;
}

/**
 * Apply a fault to a file on disk. Returns a handle whose `restore()` puts the
 * original back; `applied` is false and nothing is written when the anchor does
 * not hit exactly as declared.
 */
export function applyFault(projectDir, fault, opts = {}) {
  const path = join(projectDir, fault.file);
  assertInsideProject(projectDir, fault.file, path);
  const anchor = locate(readFileSync(path, 'utf8'), fault);
  if (anchor.status !== 'ok') return { anchor, applied: false, restore: () => {} };
  // The same object, never a spread: `restoreSkipped` is set on it later.
  const handle = applyContent(projectDir, fault.file, (src) => mutate(src, fault), opts);
  handle.anchor = anchor;
  return handle;
}
