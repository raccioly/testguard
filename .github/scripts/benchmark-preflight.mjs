#!/usr/bin/env node
// Pre-flight cost on a generated large repository (#283), as ratios, never absolute seconds.
// A neutral node:test project with --files tracked files and --claims claims. Base and head probe it on this
// runner in interleaved rounds whose order rotates, and the MEDIANS are compared:
//   - refusing a dirty fault target (no runner may be asked to list tests first) and finishing one claim must
//     each take no more than --max-ratio times as long on head as on base;
//   - on head alone, the refusal must take no more than --max-refusal-share of one full one-claim probe, so
//     the check keeps passing after base and head are the same commit.
// A slow or noisy runner moves every strategy alike, so it cannot fail this alone.
// node .github/scripts/benchmark-preflight.mjs --before-ref <SHA> --out <dir>
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { probe as after } from '../../src/probe/probe.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const { values } = parseArgs({ options: {
  out: { type: 'string' }, 'before-ref': { type: 'string' },
  files: { type: 'string', default: '1500' }, claims: { type: 'string', default: '150' }, rounds: { type: 'string', default: '5' },
  'max-ratio': { type: 'string', default: '1.25' }, 'max-refusal-share': { type: 'string', default: '0.5' },
} });
assert(values.out && /^[0-9a-f]{40}$/.test(values['before-ref'] ?? ''), '--out and an exact --before-ref commit SHA are required');
const files = Number(values.files);
const claimCount = Number(values.claims);
const rounds = Number(values.rounds);
const maxRatio = Number(values['max-ratio']);
const maxShare = Number(values['max-refusal-share']);
assert(Number.isSafeInteger(files) && Number.isSafeInteger(claimCount) && claimCount >= 10 && files >= claimCount * 2 + 10, '--files must exceed twice --claims');
assert(Number.isSafeInteger(rounds) && rounds >= 3 && rounds % 2 === 1, '--rounds must be an odd integer of at least 3, so the median is a sample');
const out = resolve(values.out);
mkdirSync(out, { recursive: true, mode: 0o700 });
const tool = mkdtempSync(join(tmpdir(), 'tg-preflight-base-'));
const dir = mkdtempSync(join(tmpdir(), 'tg-preflight-repo-'));
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', timeout: 60000 }).trim();

function generate() {
  mkdirSync(join(dir, 'src')); mkdirSync(join(dir, 'test'));
  writeFileSync(join(dir, 'package.json'), '{"name":"preflight-bench","private":true,"type":"module"}\n');
  writeFileSync(join(dir, '.gitignore'), '.testguard\nnode_modules\n');
  const claims = [];
  let count = 1;
  for (let i = 0; i < claimCount; i += 1) {
    writeFileSync(join(dir, 'src', `m${i}.mjs`), `export const f${i} = (x) => x + ${i + 1};\n`);
    writeFileSync(join(dir, 'test', `m${i}.test.mjs`), `import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { f${i} } from '../src/m${i}.mjs';\ntest('f${i}', () => { assert.equal(f${i}(1), ${i + 2}); });\n`);
    count += 2;
    claims.push({
      id: `PRE-${i}`, statement: `Module ${i} adds its constant.`, source: { kind: 'spec', ref: 'preflight' }, severity: 'low', producedBy: { producer: 'agent', by: 'bench' },
      ...(i % 2 ? { defendedBy: [`test/m${i}.test.mjs`] } : {}),
      faults: [{ id: 'F1', description: 'sum becomes difference', faultClass: 'literal-changed', file: `src/m${i}.mjs`, find: `x + ${i + 1}`, replace: `x - ${i + 1}`, producedBy: { producer: 'agent', by: 'bench' } }],
    });
  }
  for (let k = 0; count < files; k += 1, count += 1) {
    const d = join(dir, 'data', `d${Math.floor(k / 50)}`);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, `f${k}.json`), `{"k":${k}}\n`);
  }
  for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.name=bench', '-c', 'user.email=bench@example.invalid', 'commit', '-qm', 'preflight']]) git(...args);
  return { schemaVersion: 1, claims };
}

try {
  const archive = execFileSync('git', ['archive', '--format=tar', values['before-ref']], { cwd: root, maxBuffer: 64 * 1024 * 1024, timeout: 60000 });
  execFileSync('tar', ['-xf', '-', '-C', tool], { input: archive, timeout: 60000 });
  symlinkSync(join(root, 'node_modules'), join(tool, 'node_modules'), 'junction');
  const { probe: before } = await import(pathToFileURL(join(tool, 'src/probe/probe.mjs')).href);
  const all = generate();
  const only = (ids) => ({ ...all, claims: all.claims.filter((c) => ids.includes(c.id)) });
  const target = join(dir, 'src', 'm5.mjs');
  const original = readFileSync(target, 'utf8');
  const common = { projectDir: dir, mode: 'worktree', runnerName: 'node-test', confirmRuns: 1, workers: 1, serial: true, budgetMs: 120000, escalate: false };

  const timed = async (name, fn) => { const start = performance.now(); try { await fn(); } catch (error) { return { ms: performance.now() - start, error }; } return { ms: performance.now() - start }; };
  const scenarios = {
    // Dirty fault target: both versions must refuse; only the time differs.
    refusal: async (probe) => {
      appendFileSync(target, '// uncommitted\n');
      try {
        const r = await timed('refusal', () => probe({ ...common, claims: only(['PRE-5', 'PRE-6', 'PRE-7']) }));
        assert(r.error && /uncommitted changes/.test(r.error.message), 'a dirty fault target must be refused');
        return r.ms;
      } finally { writeFileSync(target, original); }
    },
    // One claim, clean tree: scratch worktree, discovery and the run.
    oneClaim: async (probe) => {
      // The clean path is what this scenario measures: anything uncommitted would send both sides down the dirty one.
      assert.equal(git('status', '--porcelain'), '', 'the repository must be clean before a one-claim sample');
      const r = await timed('one-claim', () => probe({ ...common, claims: only(['PRE-5']) }));
      assert(!r.error, `one claim must probe: ${r.error?.message}`);
      return r.ms;
    },
  };

  const samples = { refusal: { before: [], after: [] }, oneClaim: { before: [], after: [] } };
  for (let round = 0; round < rounds; round += 1) {
    for (const name of Object.keys(scenarios)) {
      const order = round % 2 === 0 ? ['before', 'after'] : ['after', 'before'];
      for (const side of order) samples[name][side].push(await scenarios[name](side === 'before' ? before : after));
    }
  }
  const m = (name, side) => median(samples[name][side]);
  const result = {
    files, claims: claimCount, rounds,
    refusalRatio: m('refusal', 'after') / m('refusal', 'before'),
    oneClaimRatio: m('oneClaim', 'after') / m('oneClaim', 'before'),
    refusalShare: m('refusal', 'after') / m('oneClaim', 'after'),
    samples,
  };
  writeFileSync(join(out, 'preflight.json'), JSON.stringify(result, null, 2));
  const verdict = `refusal head/base ${result.refusalRatio.toFixed(3)}, one claim head/base ${result.oneClaimRatio.toFixed(3)} (max ${maxRatio}); refusal is ${result.refusalShare.toFixed(3)} of one head probe (max ${maxShare}); medians of ${rounds} interleaved rounds, ${files} files, ${claimCount} claims`;
  console.log(verdict);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Probe pre-flight, base vs head\n\n${verdict}\n`);
  assert(result.refusalRatio <= maxRatio, `head refuses a dirty tree in ${result.refusalRatio.toFixed(3)}x the time of base (max ${maxRatio})`);
  assert(result.oneClaimRatio <= maxRatio, `head probes one claim in ${result.oneClaimRatio.toFixed(3)}x the time of base (max ${maxRatio})`);
  assert(result.refusalShare <= maxShare, `refusing a dirty tree takes ${result.refusalShare.toFixed(3)} of a one-claim probe on head (max ${maxShare}): a refusal must cost about what git status costs`);
} finally {
  rmSync(tool, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
}
