// @req FR-08
// CI compares a pull request's claims with the commit it forked from, not with the tip of the base branch.
// A claim main gained after the fork is not something the PR removed; a claim the PR inherited and dropped still is.
import { describe, it, expect } from 'vitest';
import { cpSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { computeRemovedClaims } from '../src/claims/removed.mjs';
import { loadClaims } from '../src/claims/load.mjs';
import { FIXTURE_GIT } from './helpers/git.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CI = readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');

/** A repository where main moves after a branch forks: main adds a claim, the branch drops an inherited one. */
function forkedRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'tg-since-base-'));
  cpSync(join(ROOT, 'fixtures', 'known-answer'), dir, { recursive: true, filter: (s) => !/node_modules|\.flake-counter|\.testguard/.test(s) });
  const git = (...args) => {
    const r = spawnSync('git', [...FIXTURE_GIT, '-c', 'user.email=s@example.invalid', '-c', 'user.name=s', ...args], { cwd: dir, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout.trim();
  };
  const claimsPath = join(dir, 'testguard.claims.json');
  const edit = (fn) => { const doc = JSON.parse(readFileSync(claimsPath, 'utf8')); fn(doc); writeFileSync(claimsPath, JSON.stringify(doc, null, 2) + '\n'); };
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  git('checkout', '-q', '-b', 'pr');
  git('checkout', '-q', 'main');
  // main moves on: it gains a claim the PR branch has never seen.
  edit((doc) => { doc.claims.push({ ...doc.claims[0], id: 'ADDED-ON-MAIN-AFTER-THE-FORK' }); });
  git('commit', '-q', '-am', 'main gains a claim');
  git('checkout', '-q', 'pr');
  const since = (ref) => computeRemovedClaims({ projectDir: dir, ref, claimsPath, current: loadClaims(claimsPath) });
  return { git, edit, since, mergeBase: () => git('merge-base', 'HEAD', 'main') };
}

describe('claims --since in CI: the merge base, not the tip of the base branch', () => {
  it('the tip of main flags a claim main gained after the fork as removed (the failure this fixes)', () => {
    const r = forkedRepo();
    expect(r.since('main').removed.map((f) => f.claimId)).toContain('ADDED-ON-MAIN-AFTER-THE-FORK');
  });

  it('the merge base does not: that claim was never in the PR', () => {
    const r = forkedRepo();
    expect(r.since(r.mergeBase()).removed).toEqual([]);
  });

  it('the merge base is as strict about what the PR removed: a claim the PR inherited and dropped is still reported', () => {
    const r = forkedRepo();
    r.edit((doc) => { doc.claims = doc.claims.filter((c) => c.id !== 'REDACT-003'); });
    expect(r.since(r.mergeBase()).removed.map((f) => f.claimId)).toEqual(['REDACT-003']);
  });
});

describe('the CI step that checks removals', () => {
  const step = CI.slice(CI.indexOf('- name: claims — no claim or fault removed without a reason'));
  const run = /run: (.*)/.exec(step)[1];

  it('compares with the merge base of HEAD and the base branch', () => {
    expect(run).toContain('git merge-base HEAD "origin/${{ github.base_ref }}"');
    expect(run).toMatch(/claims \. --since "\$\(git merge-base/);
  });

  it('does not compare with the tip of the base branch directly', () => {
    expect(run).not.toMatch(/--since "origin\//);
  });
});
