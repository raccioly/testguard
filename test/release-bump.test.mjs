import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveReleaseBump, hasBreakingChangelog, hasBreakingCommits, applyBump } from '../.github/scripts/release-bump.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

describe('release-bump guard prevents breaking releases from shipping as patches', () => {
  it('promotes patch to minor (pre-1.0) when CHANGELOG [Unreleased] contains ### BREAKING', () => {
    const changelog = '# Changelog\n\n## [Unreleased]\n\n### BREAKING\n\n- Drop old command\n\n## [0.26.7]\n';
    expect(hasBreakingChangelog(changelog)).toBe(true);
    expect(resolveReleaseBump({ requestedBump: 'patch', changelogText: changelog, currentVersion: '0.26.7' })).toEqual({ bump: 'minor', breaking: true });
    expect(applyBump('0.26.7', 'minor')).toBe('0.27.0');
  });

  it('promotes patch to minor (pre-1.0) on !: or BREAKING CHANGE commit messages', () => {
    expect(hasBreakingCommits('abc1234 feat!: drop legacy mode')).toBe(true);
    expect(hasBreakingCommits('abc1234 feat: update\nBREAKING CHANGE: removed flag')).toBe(true);
    expect(resolveReleaseBump({ requestedBump: 'patch', commitMessages: 'abc1234 feat!: drop legacy mode', currentVersion: '0.26.7' })).toEqual({ bump: 'minor', breaking: true });
  });

  it('keeps patch when no breaking changes exist and promotes pre-1.0 minor vs 1.0+ major cleanly', () => {
    expect(resolveReleaseBump({ requestedBump: 'patch', changelogText: '## [Unreleased]\n\n### Fixed\n- small fix\n', currentVersion: '0.26.7' })).toEqual({ bump: 'patch', breaking: false });
    expect(resolveReleaseBump({ requestedBump: 'patch', commitMessages: 'abc1234 feat!: drop v1', currentVersion: '1.2.3' })).toEqual({ bump: 'major', breaking: true });
  });

  it('scheduled-release.yml invokes release-bump.mjs so automated runs cannot downgrade a breaking change to patch', () => {
    const wf = readFileSync(join(ROOT, '.github', 'workflows', 'scheduled-release.yml'), 'utf8');
    // The version bump itself must come from release-bump.mjs, fed the
    // changelog and the commit log, not from the requested input alone.
    const bumpLine = wf.split('\n').find((l) => /^\s*BUMP=/.test(l));
    expect(bumpLine).toMatch(/BUMP=\$\(node \.github\/scripts\/release-bump\.mjs /);
    expect(bumpLine).toContain('--changelog CHANGELOG.md');
    expect(bumpLine).toContain('--commits ');
    expect(wf).toMatch(/applyBump\('\$OLD', '\$BUMP'\)/);
    const cl = readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8');
    expect(cl).toMatch(/^## \[0\.27\.0\]/m);
    expect(cl).toMatch(/^### BREAKING/m);
  });

  it('the release-bump.mjs command line promotes a requested patch when the changelog is breaking', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tg-release-bump-'));
    try {
      writeFileSync(join(dir, 'CHANGELOG.md'), '# Changelog\n\n## [Unreleased]\n\n### BREAKING\n\n- Drop old command\n');
      writeFileSync(join(dir, 'commits.txt'), 'abc1234 fix: small\n');
      const r = spawnSync(process.execPath, [join(ROOT, '.github', 'scripts', 'release-bump.mjs'), '--requested', 'patch', '--current', '0.26.7', '--changelog', join(dir, 'CHANGELOG.md'), '--commits', join(dir, 'commits.txt')], { encoding: 'utf8' });
      expect(r.status).toBe(0);
      expect(r.stdout.trim()).toBe('minor');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
