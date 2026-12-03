// @req NFR-05
// Every CI job that installs with `npm ci` reads npm's cache (setup-node `cache: npm`, keyed on every lockfile the job installs from)
// and installs with --prefer-offline, so a slow or idle registry does not fail a job that already holds the tarballs.
// `npm ci` still checks every tarball against the integrity hash in the lockfile, cached or fetched, so the supply-chain check is unchanged.
import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { parseYaml } from './helpers/yaml.mjs';
import { ROOT } from './helpers/release-project.mjs';

const ci = parseYaml(join(ROOT, '.github', 'workflows', 'ci.yml'))[0];
const installs = (job) => (job.steps ?? []).flatMap((s) => String(s.run ?? '').split('\n').map((l) => l.trim()).filter((l) => /^npm ci\b/.test(l)));
const jobsThatInstall = Object.entries(ci.jobs).filter(([, job]) => installs(job).length > 0);

describe('ci.yml: every job that runs npm ci uses the npm cache', () => {
  it('finds the jobs that install (so the checks below are not vacuous)', () => {
    expect(jobsThatInstall.length).toBeGreaterThanOrEqual(10);
  });

  it.each(jobsThatInstall)('%s: each npm ci is --prefer-offline', (_name, job) => {
    for (const line of installs(job)) expect(line).toMatch(/^npm ci --prefer-offline\b/);
  });

  it.each(jobsThatInstall)('%s: setup-node caches npm on the lockfile of every install the job runs', (name, job) => {
    const setup = (job.steps ?? []).filter((s) => String(s.uses ?? '').startsWith('actions/setup-node@'));
    expect(setup.length, name).toBeGreaterThan(0);
    const lockfiles = new Set(['package-lock.json', ...installs(job).map((l) => /--prefix (\S+)/.exec(l)?.[1]).filter(Boolean).map((dir) => `${dir}/package-lock.json`)]);
    for (const s of setup) {
      expect(s.with.cache, name).toBe('npm');
      if (lockfiles.size > 1) {
        const paths = String(s.with['cache-dependency-path'] ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
        for (const lock of lockfiles) expect(paths, `${name}: ${lock}`).toContain(lock);
      }
    }
  });
});
