/**
 * #260 `--warm-runner`: the pure rules for which vitest runs a long-lived
 * process may serve. Nothing here starts a process; the engine and the vitest
 * adapter read these answers. GATE-SEMANTICS.md, "A warm vitest runner".
 */

/** The vitest versions a warm process serves: 3 and later, and only a version that is known. */
export const warmSupportedVersion = (version) => Number.parseInt(version ?? '', 10) >= 3;

/**
 * Does `--warm-runner` apply to this run at all? Asked for, vitest as the
 * project runner resolved from the project's own `node_modules` (the same
 * package the fresh command line runs), a known version 3 or later, and no `--runner-cmd` (a command
 * TestGuard does not build is never served by a process TestGuard keeps).
 * When it does not apply, every run is a fresh process and nothing is recorded.
 */
export const warmApplies = ({ requested, runnerName, version, source, commandTemplate } = {}) =>
  (requested === true || requested === 'auto') && runnerName === 'vitest' && source === 'project' && !commandTemplate && warmSupportedVersion(version);

/**
 * May this run be served by the tree's warm process? The first run of every
 * measurement in a tree is fresh, so a kill never rests on a warm run alone.
 *
 * `kind`      baseline | probe | escalation
 * `ranHere`   how many runs of this measurement this tree has already served
 * `earlier`   the outcomes of the earlier runs of this measurement (any tree)
 *
 * A baseline is expected green (earlier all 'pass') after its fresh first run.
 * A probe or an escalation run is warm only after fresh runs that all failed:
 * a fault that survived, or a run that passed, is measured with fresh
 * processes. Anything else (the negative control, a single-use tree) never asks.
 */
export function warmRunAllowed({ kind, ranHere = 0, earlier = [] } = {}) {
  if (ranHere < 1 || earlier.length < 1) return false;
  if (kind === 'baseline') return earlier.every((outcome) => outcome === 'pass');
  if (kind === 'probe' || kind === 'escalation') return earlier.every((outcome) => outcome === 'fail');
  return false;
}

/** The vitest and vite configuration file names a fault must never be warm on (the server loaded them once). */
const CONFIG_NAME = /(?:^|\/)(?:vitest|vite)(?:\.[\w-]+)?\.(?:config|workspace)\.(?:[cm]?[jt]s|json)$/;

/** Is `file` (project-relative) a vitest or vite configuration or workspace file? Config dependencies are the session's to name. */
export const isVitestConfigFile = (file) => CONFIG_NAME.test(String(file).replaceAll('\\', '/'));

/**
 * Which process served a run that was made of `parts`: `warm` when any part
 * was, else `fresh`. Only called under `--warm-runner`.
 */
export const processOf = (parts) => (parts.some((part) => part?.warm === true) ? 'warm' : 'fresh');
