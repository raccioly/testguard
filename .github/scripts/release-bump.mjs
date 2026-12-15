#!/usr/bin/env node
/**
 * Decide whether the weekly release may be a `patch` or must be bumped to
 * `minor` (pre-1.0) / `major` (1.0+) because unreleased changes or commits
 * contain breaking changes.
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** Extract the body under `## [Unreleased]` up to the next version heading. */
export function unreleasedSection(changelogText) {
  const m = /^## \[Unreleased\][^\n]*\n([\s\S]*?)(?=^## \[|\Z)/m.exec(changelogText ?? '');
  if (m) return m[1];
  const idx = (changelogText ?? '').indexOf('## [Unreleased]');
  if (idx === -1) return '';
  const rest = changelogText.slice(idx).replace(/^## \[Unreleased\][^\n]*\n?/, '');
  const next = rest.search(/^## \[/m);
  return next === -1 ? rest : rest.slice(0, next);
}

/** True when `[Unreleased]` carries a `### BREAKING` section. */
export function hasBreakingChangelog(changelogText) {
  const section = unreleasedSection(changelogText);
  return /^###\s+BREAKING\b/im.test(section);
}

/** True when any commit subject/body uses Conventional Commit `!:` or `BREAKING CHANGE`. */
export function hasBreakingCommits(commitText) {
  if (!commitText) return false;
  return /^(?:[0-9a-f]+\s+)?[a-z]+(?:\([^)]*\))?!:/im.test(commitText) || /\bBREAKING[ -]CHANGE\b/.test(commitText);
}

/** Never allow `patch` when breaking changes are present. */
export function resolveReleaseBump({ requestedBump = 'patch', changelogText = '', commitMessages = '', currentVersion = '0.0.0' } = {}) {
  const major = Number(String(currentVersion).split('.')[0] || 0);
  const breaking = hasBreakingChangelog(changelogText) || hasBreakingCommits(commitMessages);
  if (!breaking) return { bump: requestedBump, breaking: false };
  const minimum = major === 0 ? 'minor' : 'major';
  if (requestedBump === 'patch') return { bump: minimum, breaking: true };
  if (minimum === 'major' && requestedBump === 'minor') return { bump: 'major', breaking: true };
  return { bump: requestedBump, breaking: true };
}

/** Compute the next semver string given a bump level. */
export function applyBump(currentVersion, bump) {
  const [a, b, c] = String(currentVersion).split('.').map(Number);
  if (bump === 'major') return `${a + 1}.0.0`;
  if (bump === 'minor') return `${a}.${b + 1}.0`;
  return `${a}.${b}.${c + 1}`;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const get = (flag) => {
    const i = args.indexOf(flag);
    return i === -1 ? undefined : args[i + 1];
  };
  const requestedBump = get('--requested') || 'patch';
  const currentVersion = get('--current') || JSON.parse(readFileSync('package.json', 'utf8')).version;
  const changelogPath = get('--changelog');
  const commitsPath = get('--commits');
  const changelogText = changelogPath ? readFileSync(changelogPath, 'utf8') : '';
  const commitMessages = commitsPath ? readFileSync(commitsPath, 'utf8') : '';
  const { bump } = resolveReleaseBump({ requestedBump, changelogText, commitMessages, currentVersion });
  process.stdout.write(`${bump}\n`);
}
