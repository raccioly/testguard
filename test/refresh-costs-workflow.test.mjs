// @req NFR-05
// The weekly job that keeps the committed cost maps recent (so the age test in test/probe-costs.test.mjs never fires on its own):
// which runs it picks, and what the workflow may do. It opens a pull request from a branch; it never pushes to main.
import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseYaml } from './helpers/yaml.mjs';
import { ROOT } from './helpers/release-project.mjs';
import { probeSummary, probeText, titleOf, unitSummary, unitText } from '../.github/scripts/refresh-summary.mjs';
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

describe('refresh-summary: the numbers a refresh pull request carries, and the mark when the unit budgets rise', () => {
  const unitMap = (k) => ({ version: 2, normalized: true, wallPermille: { 24: 500 }, ratioOrderVersion: { 24: 1 }, reports: { 24: 3 }, files: { 'a.test.mjs': { 24: Math.round(100000 * k) }, 'b.test.mjs': { 24: 60000 }, 'c.test.mjs': { 24: 50000 }, 'd.test.mjs': { 24: 20000 } } });
  const files = ['a.test.mjs', 'b.test.mjs', 'c.test.mjs', 'd.test.mjs'];

  it('unit: a rise of the budget sum above 5% marks the title and the first line of the body, a small one does not', () => {
    const small = unitSummary(unitMap(1), unitMap(1.1), files);
    expect(small.perVersion[0].pct).toBeGreaterThan(0);
    expect(small.perVersion[0].pct).toBeLessThan(5);
    expect(small.marked).toBe(false);
    expect(titleOf('unit', small.marked, small.rise)).toBe('refresh the unit shard cost map');
    expect(unitText(small).startsWith('Weekly refresh of')).toBe(true);

    const big = unitSummary(unitMap(1), unitMap(1.5), files);
    expect(big.marked).toBe(true);
    expect(big.rise).toBeCloseTo(16.67, 1);
    expect(titleOf('unit', big.marked, big.rise)).toBe('refresh the unit shard cost map [cost up 16.7%]');
    expect(unitText(big).split('\n')[0]).toMatch(/^\*\*Cost up 16\.7%\*\*: a derived shard budget sum rose by more than 5%/);
  });

  it('unit: the mark follows the derived budgets, so a rise of only the wall-to-work ratio marks it while no file cost changed', () => {
    const higherRatio = { ...unitMap(1), wallPermille: { 24: 700 } };
    const s = unitSummary(unitMap(1), higherRatio, files);
    expect(s.top).toEqual([]);
    expect(s.perVersion[0].after).toBeGreaterThan(s.perVersion[0].before * 1.05);
    expect(s.marked).toBe(true);
  });

  it('unit: the body has the budget sum before and after per Node version and the files that changed most', () => {
    const text = unitText(unitSummary(unitMap(1), unitMap(1.5), files));
    expect(text).toContain('| Node 24 | 150.0 s | 175.0 s | +16.7% |');
    expect(text).toContain('| `a.test.mjs` | 100.0 s | 150.0 s | +50.0% |');
  });

  it('unit: lists at most the 5 files that changed most, biggest first, and a fall is not a rise', () => {
    const many = (f) => ({ ...unitMap(1), files: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`f${i}.test.mjs`, { 24: 10000 + f(i) }])) });
    const names = Array.from({ length: 8 }, (_, i) => `f${i}.test.mjs`);
    const s = unitSummary(many(() => 0), many((i) => (i === 3 ? -5000 : (i + 1) * 1000)), names);
    expect(s.top.map((r) => r.name)).toEqual(['f7.test.mjs', 'f6.test.mjs', 'f5.test.mjs', 'f3.test.mjs', 'f4.test.mjs']);
    const fall = unitSummary(unitMap(1.5), unitMap(1), files);
    expect(fall.rise).toBe(0);
    expect(fall.marked).toBe(false);
  });

  it('probe: the total and the heaviest planned shard before and after, and the 5 claims that changed most', () => {
    const claimsDoc = { claims: Array.from({ length: 8 }, (_, i) => ({ id: `C${i}`, faults: [{}] })) };
    const map = (f) => ({ claims: Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`C${i}`, { ms: 10000 + f(i), sets: [] }])) });
    const s = probeSummary(map(() => 0), map((i) => i * 1000), claimsDoc, 2);
    expect(s.total).toEqual({ before: 80000, after: 108000 });
    expect(s.heaviest.before).toBe(40000);
    expect(s.heaviest.after).toBeGreaterThan(54000 - 1);
    expect(s.top.map((r) => r.name)).toEqual(['C7', 'C6', 'C5', 'C4', 'C3']);
    const text = probeText(s);
    expect(text).toContain('| Total cost of the claims | 80.0 s | 108.0 s | +35.0% |');
    expect(text).toContain('| `C7` | 10.0 s | 17.0 s | +70.0% |');
  });

  it.each(['unit', 'probe'])('%s: as a command on an unchanged tree it prints the plain title and writes a body without a mark', (kind) => {
    const dir = mkdtempSync(join(tmpdir(), 'refresh-summary-'));
    try {
      const r = spawnSync(process.execPath, [join(ROOT, '.github', 'scripts', 'refresh-summary.mjs'), kind, join(dir, 'body.md')], { cwd: ROOT, encoding: 'utf8' });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout.trim()).toBe(kind === 'unit' ? 'refresh the unit shard cost map' : 'refresh the self-probe shard cost map');
      const body = readFileSync(join(dir, 'body.md'), 'utf8');
      expect(body).not.toContain('Cost up');
      expect(body).toContain('not auto-merged');
    } finally { rmSync(dir, { recursive: true, force: true }); }
    expect(spawnSync(process.execPath, [join(ROOT, '.github', 'scripts', 'refresh-summary.mjs')], { encoding: 'utf8' }).status).toBe(2);
  });

  it('the jobs put the computed title and body on the pull request', () => {
    for (const [job, kind] of [['probe-costs', 'probe'], ['shard-costs', 'unit']]) {
      const text = runText(job);
      expect(text).toContain(`TITLE=$(node .github/scripts/refresh-summary.mjs ${kind} "$RUNNER_TEMP/pr-body.md")`);
      expect(text).toMatch(/open-refresh-pr\.sh chore\/refresh-[a-z-]+ "\$TITLE" "\$RUNNER_TEMP\/pr-body\.md"/);
      expect(text).not.toContain('printf');
    }
  });

  it('auto-merge.yml never merges a refresh pull request: it takes dependabot, `release:` titles and policy-checked Jules only', () => {
    const merge = readFileSync(join(ROOT, '.github', 'workflows', 'auto-merge.yml'), 'utf8');
    expect(merge).not.toMatch(/refresh/i);
    expect(merge).not.toContain('chore:');
    // A github-actions[bot] pull request is merged only when its title is `release: vX.Y.Z`; any other title reaches the final else.
    expect(merge).toContain("author === 'github-actions[bot]' && /^release: v\\d+\\.\\d+\\.\\d+/.test(pr.title || '')");
    expect(merge).toContain('not a handled bot; leaving alone');
    const release = /^release: v\d+\.\d+\.\d+/;
    expect(release.test('chore: refresh the unit shard cost map')).toBe(false);
    expect(release.test('chore: refresh the unit shard cost map [cost up 16.7%]')).toBe(false);
  });
});
