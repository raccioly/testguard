// A shared V8 compile cache for the vitest children of one command (#261, Part A).
//
// Every run starts a Node process that parses and compiles vitest, vite and the
// project's own modules again. Node 22.1 and later can keep the compiled code on
// disk (NODE_COMPILE_CACHE). Measured on this repository's corpus, serial and with
// four fault workers: vitest subjects ran 10 to 13% faster; jest and node:test
// subjects under 2%, so only the vitest runner gets it (the numbers are in the
// #261 pull request).
//
// What keeps it safe:
// - One directory per command and scratch root, created under the scratch root
//   and removed when the command ends. A cache never outlives the command that
//   made it, so nothing is read across commands and a changed instrument,
//   resolver or runner version cannot meet a stale entry.
// - V8 keys each entry on the source text and the Node version, so a faulted
//   file never meets the compiled code of the original; a changed file is
//   compiled again.
// - Node writes an entry to a temporary name and renames it, so processes that
//   share the directory (`--fault-workers`) never read a half-written entry
//   (test/compile-cache.test.mjs stresses it).
// - A caller who set NODE_COMPILE_CACHE or NODE_DISABLE_COMPILE_CACHE keeps what
//   they set; a Node without the feature gets nothing.
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import module from 'node:module';
import { scratchRoot } from '../../scratch-dir.mjs';
import { registerCleanup } from './lifecycle.mjs';
import { recordOwner } from '../../clean/owner.mjs';

const directories = new Map();

/** Does this Node keep a compile cache on disk? */
export const compileCacheSupported = () => typeof module.enableCompileCache === 'function';

/**
 * The environment that gives a runner child the command's shared compile cache:
 * `{ NODE_COMPILE_CACHE }`, or `{}` when it does not apply.
 */
export function compileCacheEnv(environment = process.env) {
  if (!compileCacheSupported() || environment.NODE_COMPILE_CACHE || environment.NODE_DISABLE_COMPILE_CACHE) return {};
  const base = scratchRoot();
  let dir = directories.get(base);
  if (dir === undefined) {
    try { dir = mkdtempSync(join(base, 'testguard-compile-cache-')); } catch { return {}; }
    const dropOwner = recordOwner(base, dir);
    registerCleanup(() => { rmSync(dir, { recursive: true, force: true }); dropOwner(); directories.delete(base); });
    directories.set(base, dir);
  }
  return { NODE_COMPILE_CACHE: dir };
}
