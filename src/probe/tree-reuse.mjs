import { NO_HOOKS, gitRaw, scratchGitEnv } from '../git.mjs';

/**
 * Keeping the baseline phase's scratch trees for the fault phase (#293).
 * Creating a tree costs a checkout (seconds on a large repository) and
 * removing one a delete; a baseline never applies a fault, so its tree can
 * serve a fault worker. Never on trust: a tree is reused only when git sees it
 * exactly as it was right after it was created (tracked and untracked files;
 * ignored ones such as the borrowed node_modules are the layout itself).
 */

/** What git says about a tree: porcelain status including untracked and matching ignored entries. */
export const treeState = (dir) => gitRaw(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching'], dir);

/**
 * Reset tracked edits and remove both untracked and newly created ignored
 * residue inside a scratch worktree, while excluding the entries that existed
 * at creation (such as borrowed `node_modules` links, gitignored or not) and
 * verifying `treeState` matches the original clean snapshot.
 */
export function resetCleanTree(tree, expectedState = tree?.stateAtCreation) {
  if (!tree?.iso || tree.iso.mode !== 'worktree' || expectedState === undefined) return false;
  try {
    const env = scratchGitEnv();
    gitRaw([...NO_HOOKS, 'checkout', '--', '.'], tree.iso.root, env);
    const excludes = [];
    for (const entry of String(expectedState).split('\0')) {
      if (!entry.startsWith('?? ') && !entry.startsWith('!! ')) continue;
      const rel = entry.slice(3).replace(/\/+$/, '');
      if (!rel) continue;
      excludes.push('-e', `/${rel}`, '-e', `/${rel}/`);
    }
    gitRaw([...NO_HOOKS, 'clean', '-fdx', ...excludes], tree.iso.root, env);
    return treeState(tree.iso.root) === expectedState;
  } catch {
    return false;
  }
}

/**
 * Select a verified-clean tree for `runCarry`: reuse `primary` only when
 * `resetCleanTree` confirms it matches `primaryState`, else allocate a fresh tree.
 */
export function selectCleanCarryTree({ iso, primary, primaryState, freshTree, reset = resetCleanTree }) {
  if (iso?.mode !== 'worktree' || primaryState === undefined) return { tree: primary, iso, fresh: false };
  if (reset(primary, primaryState)) return { tree: primary, iso, fresh: false };
  const tree = freshTree(0, { warm: false });
  return { tree, iso: tree.iso, fresh: true };
}

/**
 * The fault slots for workers 1..n-1: each kept tree of that worker index
 * whose state is unchanged, else a fresh one. Kept trees nobody reuses are
 * released. Returns the slots and how many trees were reused.
 */
export function fillSlots({ kept, count, fresh, release, stateOf = (tree) => treeState(tree.iso.root) }) {
  const slots = [];
  let reused = 0;
  const byWorker = new Map(kept.map((tree) => [tree.worker, tree]));
  for (let i = 1; i < count; i++) {
    const tree = byWorker.get(i);
    byWorker.delete(i);
    let clean = false;
    if (tree) {
      try { clean = stateOf(tree) === tree.stateAtCreation; } catch { clean = false; }
      if (!clean) release(tree);
    }
    if (clean) reused++;
    slots.push(clean ? tree : fresh(i));
  }
  for (const tree of byWorker.values()) release(tree);
  return { slots, reused };
}
