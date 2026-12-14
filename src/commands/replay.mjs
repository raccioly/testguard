import { dirname, join, resolve } from 'node:path';
import { replay, calibrationFrom, renderReplay } from '../replay/replay.mjs';
import { writeSpecDoc } from '../evidence/writer.mjs';
import { createCommandBudget, parseCommandBudget } from '../command-budget.mjs';
import { runnerOptions } from './runner-options.mjs';
import { configUncommitted, CONFIG_FILE } from '../config/project-config.mjs';

export const replayPath = (projectDir) => join(projectDir, '.testguard', 'replay.json');
export const calibrationPath = (projectDir) => join(projectDir, '.testguard', 'calibration.json');

const suppliedMax = (raw) => { if (raw === undefined) return undefined; const n = Number(raw); return Number.isInteger(n) && n >= 1 ? n : null; };

export async function replayCommand({ projectDir, values, version, projectConfig }, io) {
  const range = values.since ?? values.changed;
  if (!range) {
    io.err('usage: testguard replay [dir] --since <range>   (e.g. --since HEAD~50..HEAD, or a tag)');
    return 3;
  }
  const confirmRuns = Number(values.confirm);
  const budgetMs = Number(values.budget);
  const workers = Number(values.workers ?? 1);
  if (!Number.isSafeInteger(workers) || workers < 1) {
    io.err('--workers must be a positive safe integer');
    return 3;
  }
  const commandBudgetMs = parseCommandBudget(values['command-budget']);
  const limit = suppliedMax(values.max);
  if (limit === null) {
    io.err('--max must be a positive integer');
    return 3;
  }
  if (!Number.isInteger(confirmRuns) || confirmRuns < 1 || !Number.isInteger(budgetMs) || budgetMs < 1000) {
    io.err('--confirm must be a positive integer and --budget at least 1000');
    return 3;
  }
  if (commandBudgetMs === null) {
    io.err('--command-budget must be at least 1000 milliseconds');
    return 3;
  }
  const runner = runnerOptions(values);
  if (runner.error) {
    io.err(runner.error);
    return 3;
  }
  const commandBudget = createCommandBudget(commandBudgetMs);
  // Replay has no dirty rule: it runs history, not one tree. An uncommitted
  // config is still applied (it is how this command runs), and said so.
  if (!values['no-config'] && configUncommitted(projectDir)) io.err(`warning: ${CONFIG_FILE} differs from HEAD in the working tree (edited, added or deleted); its working-tree state is applied (${projectConfig?.keys.length ? projectConfig.keys.join(', ') : 'no file: the built-in defaults'}). Commit it, or pass --no-config, if that is not what you mean.`);

  const doc = await replay({
    projectDir,
    range,
    confirmRuns,
    budgetMs,
    workers,
    serial: values.serial || workers === 1,
    commandBudget,
    runnerCommand: runner.runnerCommand,
    reportFormat: runner.reportFormat,
    testGlobs: runner.testGlobs,
    runnerName: values.runner,
    nodeModules: values['node-modules'] ? resolve(values['node-modules']) : process.env.TESTGUARD_NODE_MODULES,
    python: runner.python,
    limit,
    toolVersion: version,
    onStage: !values.quiet && !values.json && process.stderr.isTTY ? ({ commit, i, n, stage }) => process.stderr.write(`\r\x1b[K  … ${commit.slice(0, 9)} (${i}/${n}) ${stage}`) : undefined,
    onProgress: values.quiet || values.json ? undefined : () => {
      if (process.stderr.isTTY) process.stderr.write('\r\x1b[K');
    },
  });

  const outPath = values.out ? resolve(values.out) : replayPath(projectDir);
  const calibration = calibrationFrom(doc, { toolVersion: version });
  // Beside the replay document, whatever --out says: the two are one result,
  // and splitting them across directories loses the pairing — and leaves a
  // file behind in a repository the run is only meant to read.
  const calPath = values['calibration-out'] ? resolve(values['calibration-out']) : values.out ? join(dirname(outPath), 'calibration.json') : calibrationPath(projectDir);
  // Replay and calibration are one result. Cross the deadline boundary only
  // after both complete documents exist in memory; serialization is then the
  // documented non-interruptible final step, so expiry can never leave half
  // of the pair as though it were complete.
  commandBudget?.assertOpen();
  writeSpecDoc('replay', outPath, doc);
  writeSpecDoc('calibration', calPath, calibration);

  if (values.json) {
    io.out(JSON.stringify({ replay: doc, calibration, paths: { replay: outPath, calibration: calPath } }, null, 2));
  } else {
    io.out(renderReplay(doc));
    io.out('');
    for (const [cls, b] of Object.entries(calibration.buckets).sort((a, b2) => b2[1].n - a[1].n)) {
      io.out(`  ${cls.padEnd(22)} missed ${String(b.positives).padStart(3)}/${String(b.n).padEnd(3)}  p=${b.p === null ? ' n/a' : b.p.toFixed(2)}  ci [${b.ci[0].toFixed(2)}, ${b.ci[1].toFixed(2)}]`);
    }
    if (Object.keys(calibration.buckets).length === 0) io.out('  no measurable bug in this range: nothing to calibrate from yet.');
    io.out('');
    io.out(`replay: ${outPath}`);
    io.out(`calibration: ${calPath}`);
  }
  // Replay reports; it never gates. A bug that escaped is history, not a
  // regression in this change, and a gate on history is a gate nobody can pass.
  return 0;
}
