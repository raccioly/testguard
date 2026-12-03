// @req NFR-05
// The weekly job that keeps the committed cost maps recent (so the age test in test/probe-costs.test.mjs never fires on its own):
// which runs it picks, and what the workflow may do. It opens a pull request from a branch; it never pushes to main.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseYaml } from './helpers/yaml.mjs';
import { ROOT } from './helpers/release-project.mjs';
import { committedProblems, pickRuns, requiredArtifacts, shortOutcome, UNIT_NODES, UNIT_SHARDS } from '../.github/scripts/pick-runs.mjs';

const budget = JSON.parse(readFileSync(join(ROOT, 'testguard.cost-budget.json'), 'utf8'));
const workflowText = readFileSync(join(ROOT, '.github', 'workflows', 'refresh-costs.yml'), 'utf8');
const workflow = parseYaml(join(ROOT, '.github', 'workflows', 'refresh-costs.yml'))[0];
const triggers = workflow.on ?? workflow[true];
const stepsOf = (job) => workflow.jobs[job].steps;
const runText = (job) => stepsOf(job).map((s) => s.run ?? '').join('\n');

describe('pick-runs: the runs a refresh may use', () => {
  const required = ['a-0', 'a-1'];
  const art = (...names) => names.map((name) => ({ name, expired: false }));
  const runs = [{ id: 5, conclusion: 'success' }, { id: 4, conclusion: 'failure' }, { id: 3, conclusion: 'success' }, { id: 2, conclusion: 'success' }, { id: 1, conclusion: 'success' }];
  const all = { 5: art('a-0', 'a-1'), 4: art('a-0', 'a-1'), 3: art('a-0', 'a-1'), 2: art('a-0', 'a-1'), 1: art('a-0', 'a-1') };

  it('takes the newest successful runs, up to the count, newest first', () => {
    expect(pickRuns({ runs, artifactsByRun: all, required, count: 3, min: 3 })).toEqual([5, 3, 2]);
    expect(pickRuns({ runs, artifactsByRun: all, required, count: 9, min: 3 })).toEqual([5, 3, 2, 1]);
  });

  it('skips a failed run, a run with an expired artifact and a run missing one, never half-using it', () => {
    const artifactsByRun = { ...all, 5: [{ name: 'a-0', expired: true }, ...art('a-1')], 3: art('a-0'), 2: art('a-0', 'a-1'), 1: art('a-0', 'a-1') };
    expect(pickRuns({ runs, artifactsByRun, required, count: 5, min: 2 })).toEqual([2, 1]);
  });

  it('stops with the number it found when there are fewer than the minimum, so nothing is changed', () => {
    expect(() => pickRuns({ runs, artifactsByRun: { ...all, 5: [], 3: [] }, required, count: 5, min: 3 })).toThrow(/only 2 usable run\(s\) of 5 listed .* at least 3, so nothing was changed/);
    expect(() => pickRuns({ runs: [], artifactsByRun: {}, required, min: 3 })).toThrow(/only 0 usable/);
  });

  it('requires every self-probe shard of the budget, and every Node leg and shard of the unit suite', () => {
    expect(requiredArtifacts('selfprobe', budget)).toEqual(Array.from({ length: budget.sharded.shards }, (_, i) => `selfprobe-shard-${i}`));
    expect(requiredArtifacts('unit', budget)).toHaveLength(UNIT_NODES.length * UNIT_SHARDS.length);
    expect(requiredArtifacts('unit', budget)).toContain('shard-report-24-3');
    expect(() => requiredArtifacts('other', budget)).toThrow(/unknown kind/);
  });

  it('fewer than the minimum ends with a notice and no change while the committed map is healthy, and fails when it is not', () => {
    const error = Object.assign(new Error('only 2 usable run(s) of 5 listed hold all 2 artifacts (a-0 ...); the map is the median over at least 3, so nothing was changed'), { short: true, usable: 2 });
    const ok = shortOutcome({ error, problems: [], ifHealthy: true });
    expect(ok.exit).toBe(0);
    expect(ok.notice).toMatch(/only 2 usable run\(s\).*still healthy.*changes nothing/);
    const bad = shortOutcome({ error, problems: ['the map names 1 claim(s) that are gone'], ifHealthy: true });
    expect(bad.exit).toBe(1);
    expect(bad.error).toMatch(/only 2 usable.*committed map is not healthy: the map names 1 claim/);
    expect(shortOutcome({ error, problems: [], ifHealthy: false }).exit).toBe(1);
  });

  it.each(['selfprobe', 'unit'])('the committed %s map is healthy now, so the first scheduled run ends green', (kind) => {
    expect(committedProblems(kind)).toEqual([]);
  });

  it('as a command with a short list, needs the repository and a kind', () => {
    const r = spawnSync(process.execPath, [join(ROOT, '.github', 'scripts', 'pick-runs.mjs')], { encoding: 'utf8', env: { ...process.env, GITHUB_REPOSITORY: '' } });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('usage: pick-runs.mjs');
  });
});

describe('refresh-costs.yml: a weekly pull request, never a push to main', () => {
  it('runs weekly and on demand', () => {
    expect(triggers.schedule).toHaveLength(1);
    expect(triggers.schedule[0].cron).toMatch(/^\d+ \d+ \* \* 1$/);
    expect(triggers).toHaveProperty('workflow_dispatch');
  });

  it('holds the least permissions the pull request flow needs, and no secret but the default token', () => {
    expect(workflow.permissions).toEqual({ actions: 'write', contents: 'write', 'pull-requests': 'write' });
    expect([...workflowText.matchAll(/secrets\.([A-Z_]+)/g)].map((m) => m[1])).toEqual([]);
    expect(workflowText).not.toMatch(/\bPAT\b|personal access/i);
  });

  it('pins every action by commit SHA', () => {
    const uses = [...workflowText.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]);
    expect(uses.length).toBeGreaterThan(0);
    for (const u of uses) expect(u, u).toMatch(/@[0-9a-f]{40}$/);
  });

  it.each(['probe-costs', 'shard-costs'])('%s: picks at least three runs, rewrites the map by script and opens a pull request from a branch', (job) => {
    const text = runText(job);
    expect(text).toMatch(/pick-runs\.mjs --kind (selfprobe|unit) --count 5 --min 3/);
    expect(text).toMatch(/refresh-(probe|shard)-costs\.mjs/);
    expect(text).toContain('.github/scripts/open-refresh-pr.sh chore/refresh-');
    expect(text).not.toMatch(/git push|origin main|--force/);
    expect(stepsOf(job)[0].with.ref).toBe('main');
  });

  it('keeps the downloaded evidence out of the commit', () => {
    for (const job of ['probe-costs', 'shard-costs']) expect(runText(job)).toContain('$RUNNER_TEMP');
  });

  it.each(['probe-costs', 'shard-costs'])('%s: a short list ends the job green and skips the rewrite and the pull request', (job) => {
    const [, ...rest] = stepsOf(job).slice(2);
    expect(runText(job)).toMatch(/--min 3 --if-healthy\)\n\s*if \[ -z "\$IDS" \]; then echo "SKIP=true" >> "\$GITHUB_ENV"; exit 0; fi/);
    expect(rest.map((s) => s.if)).toEqual(["env.SKIP != 'true'", "env.SKIP != 'true'"]);
  });

  it('the two refreshes are separate jobs, so one map lacking runs does not hold the other back', () => {
    expect(workflow.jobs['probe-costs'].needs).toBeUndefined();
    expect(workflow.jobs['shard-costs'].needs).toBeUndefined();
  });

  it('opens its pull request the way the release PR is opened: a new branch, never main, held runs approved, ci.yml dispatched when nothing started', () => {
    const script = readFileSync(join(ROOT, '.github', 'scripts', 'open-refresh-pr.sh'), 'utf8');
    expect(script).toContain('git push origin "$BRANCH"');
    expect(script).toContain('[ "$BRANCH" = "main" ]');
    expect(script).toContain('approve-held-runs.sh "$HEAD_SHA" "$PR"');
    expect(script).toContain('gh workflow run ci.yml --ref "$BRANCH"');
    expect(script).toContain('if git diff --quiet HEAD --; then');
    expect(script).not.toMatch(/git push[^\n]*(--force|main)/);
  });
});
