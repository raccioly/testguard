import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { assertSafeRef, gitSafeRefs, headSha, isEndOfOptionsUnsupported, GitError } from '../src/git.mjs';
import { changedFiles } from '../src/gate/changed.mjs';
import { claimsAt } from '../src/claims/removed.mjs';
import { FIXTURE_GIT } from './helpers/git.mjs';

const dirs = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true }); });

describe('git ref option-injection guard and --end-of-options compatibility fallback', () => {
  it('assertSafeRef rejects empty strings and any ref starting with -', () => {
    expect(() => assertSafeRef('--upload-pack=evil')).toThrow(GitError);
    expect(() => assertSafeRef('-n')).toThrow(GitError);
    expect(() => assertSafeRef('')).toThrow(GitError);
    expect(assertSafeRef('origin/main')).toBe('origin/main');
  });

  it('gitSafeRefs falls back cleanly when git rejects --end-of-options (git < 2.24)', () => {
    const seen = [];
    const mockOldGit = (args) => {
      seen.push(args);
      if (args.includes('--end-of-options')) {
        throw new GitError("error: unknown option `end-of-options'");
      }
      return 'deadbeef'.repeat(5);
    };

    expect(gitSafeRefs(['merge-base'], ['origin/main', 'HEAD'], '.', { allowDoubleDash: true, run: mockOldGit })).toBe('deadbeef'.repeat(5));
    expect(seen).toEqual([
      ['merge-base', '--end-of-options', 'origin/main', 'HEAD'],
      ['merge-base', '--', 'origin/main', 'HEAD'],
    ]);

    seen.length = 0;
    expect(gitSafeRefs(['rev-parse', '--verify'], ['HEAD^{commit}'], '.', { allowDoubleDash: false, run: mockOldGit })).toBe('deadbeef'.repeat(5));
    expect(seen).toEqual([
      ['rev-parse', '--verify', '--end-of-options', 'HEAD^{commit}'],
      ['rev-parse', '--verify', 'HEAD^{commit}'],
    ]);

    expect(isEndOfOptionsUnsupported(new Error("ambiguous argument '--end-of-options': unknown revision"))).toBe(true);
    expect(isEndOfOptionsUnsupported(new Error('fatal: Not a valid object name foo'))).toBe(false);
  });

  it('gitSafeRefs blocks leading-dash option injection before invoking git (never falls back with leading -)', () => {
    let called = false;
    const mockOldGit = () => { called = true; return 'ok'; };
    expect(() => gitSafeRefs(['show'], ['--output=/tmp/pwn:claims.json'], '.', { run: mockOldGit })).toThrow(GitError);
    expect(called).toBe(false);
  });

  it('headSha, changedFiles, and claimsAt work on a real repo and reject leading-dash refs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tg-git-compat-'));
    dirs.push(dir);
    const g = (...a) => spawnSync('git', [...FIXTURE_GIT, '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', ...a], { cwd: dir, encoding: 'utf8' });
    g('init', '-q');
    writeFileSync(join(dir, 'testguard.claims.json'), JSON.stringify({ schemaVersion: 1, claims: [] }));
    g('add', 'testguard.claims.json');
    g('commit', '-q', '-m', 'init');

    const sha = headSha(dir, 'HEAD');
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(headSha(dir, '--verify')).toBeNull();
    expect(changedFiles({ root: dir, ref: 'HEAD' }).head).toBe(sha);
    expect(() => changedFiles({ root: dir, ref: '--all' })).toThrow(GitError);
    expect(claimsAt({ projectDir: dir, ref: 'HEAD', claimsPath: join(dir, 'testguard.claims.json') })).toEqual({ schemaVersion: 1, claims: [] });
  });
});
