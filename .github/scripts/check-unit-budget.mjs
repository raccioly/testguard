#!/usr/bin/env node
/**
 * CI unit shard wall-time budget gate. Fails if any vitest shard runs zero
 * test files or exceeds the committed per-shard cap (`testguard.unit-budget.json`).
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** Evaluate one shard's duration and test file count against the budget. */
export function checkUnitBudget({ durationMs, shard, budget, testFileCount }) {
  if (!Number.isFinite(testFileCount) || testFileCount <= 0) {
    return { ok: false, message: `shard ${shard} ran zero test files` };
  }
  const limitSeconds = budget?.perShardMaxSeconds;
  if (!Number.isFinite(limitSeconds) || limitSeconds <= 0) {
    return { ok: false, message: `invalid perShardMaxSeconds budget: ${limitSeconds}` };
  }
  const durationSeconds = durationMs / 1000;
  if (durationSeconds > limitSeconds) {
    return {
      ok: false,
      message: `shard ${shard} took ${durationSeconds.toFixed(1)}s, exceeding the ${limitSeconds}s per-shard budget (${testFileCount} files)`,
    };
  }
  return {
    ok: true,
    message: `shard ${shard} passed: ${testFileCount} test files in ${durationSeconds.toFixed(1)}s (budget ${limitSeconds}s)`,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const get = (flag) => {
    const i = args.indexOf(flag);
    return i === -1 ? undefined : args[i + 1];
  };
  const durationMs = Number(get('--duration-ms'));
  const shard = get('--shard') || 'unknown';
  const reportPath = get('--report');
  const budgetPath = get('--budget') || 'testguard.unit-budget.json';

  const report = JSON.parse(readFileSync(reportPath, 'utf8'));
  const budget = JSON.parse(readFileSync(budgetPath, 'utf8'));
  const testFileCount = Array.isArray(report.testResults) ? report.testResults.length : 0;

  const result = checkUnitBudget({ durationMs, shard, budget, testFileCount });
  if (!result.ok) {
    console.error(`::error::${result.message}`);
    process.exit(1);
  }
  console.log(result.message);
}
