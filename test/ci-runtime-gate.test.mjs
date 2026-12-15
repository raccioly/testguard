import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseYaml } from './helpers/yaml.mjs';
import { checkUnitBudget } from '../.github/scripts/check-unit-budget.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

describe('CI runtime budget gate and job timeout-minutes', () => {
  it('sets timeout-minutes on every job in .github/workflows/ci.yml', () => {
    const [ci] = parseYaml(join(ROOT, '.github', 'workflows', 'ci.yml'));
    const entries = Object.entries(ci.jobs);
    expect(entries.length).toBeGreaterThanOrEqual(14);
    for (const [name, job] of entries) {
      expect(typeof job['timeout-minutes'], `job ${name} must declare timeout-minutes`).toBe('number');
      expect(job['timeout-minutes'], `job ${name} timeout-minutes must be positive`).toBeGreaterThan(0);
    }
  });

  it('unit job enforces testguard.unit-budget.json via check-unit-budget.mjs and gates test/auto-merge', () => {
    const ci = readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
    const budget = JSON.parse(readFileSync(join(ROOT, 'testguard.unit-budget.json'), 'utf8'));
    const autoMerge = readFileSync(join(ROOT, '.github', 'workflows', 'auto-merge.yml'), 'utf8');

    expect(budget.shards).toBe(3);
    expect(budget.perShardMaxSeconds).toBeLessThanOrEqual(195);
    expect(ci).toContain('check-unit-budget.mjs');
    expect(ci).toContain('testguard.unit-budget.json');
    expect(autoMerge).toContain('within the runtime budget');
  });

  it('checkUnitBudget passes within budget and fails when over budget or empty', () => {
    const budget = { shards: 3, perShardMaxSeconds: 195 };
    expect(checkUnitBudget({ durationMs: 120_000, shard: '1/3', budget, testFileCount: 110 }).ok).toBe(true);
    expect(checkUnitBudget({ durationMs: 195_001, shard: '1/3', budget, testFileCount: 110 }).ok).toBe(false);
    expect(checkUnitBudget({ durationMs: 5_000, shard: '1/3', budget, testFileCount: 0 }).ok).toBe(false);
  });
});
