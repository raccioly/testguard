// The long-lived vitest TestGuard keeps per scratch tree under `--warm-runner`
// (#260). It runs INSIDE THE PROJECT'S vitest, as a child of TestGuard, and
// imports nothing from TestGuard. GATE-SEMANTICS.md, "A warm vitest runner",
// says what it must prove before a run may be used; the client
// (src/probe/runners/vitest-warm.mjs) repeats any run it cannot use in a fresh
// process.
//
// Start:  node warm-server.mjs <projectDir> <nonce>
//         env TESTGUARD_WARM_WORDS = JSON array: ['vitest', 'run', ...options]
//         (the words of a fresh run, parsed with vitest's own CLI parser)
// Wire:   requests: one JSON object per line on stdin.
//         replies:  one JSON object per line on file descriptor 3, each with
//         the nonce. stdout and stderr belong to vitest and the project's
//         tests, and carry no protocol.
//
//   { type: 'run', id, files, project, bail, outputFile, kindsFile, expect, env }
//     -> { nonce, id, ok: true, durationMs, invalidated, verified }
//     -> { nonce, id, ok: false, reason, gated?, detail? }
//   { type: 'close' }   ends vitest and exits
//
// Never trust a module that cannot be shown to match the disk:
// - it tracks every file-backed module of every project's module graph (not
//   under node_modules), with the SHA-256 of the content it last saw;
// - before a run it hashes them again, invalidates each module whose content
//   changed (by its real path, whatever path the writer used), and where the
//   graph holds the source a module was transformed from, requires that source
//   to hash to the file on disk;
// - after the run it hashes them again: a difference means something changed a
//   file under the run.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const [projectDir, nonce] = process.argv.slice(2);
// Test only: a server that skips invalidation, so a test can show that a stale module is refused. Never set by TestGuard.
const SKIP_INVALIDATION = process.env.TESTGUARD_WARM_TEST_SKIP_INVALIDATION === '1';

const sha = (content) => createHash('sha256').update(content).digest('hex');
const diskHash = (file) => { try { return sha(readFileSync(file)); } catch { return undefined; } };
const real = (file) => { try { return realpathSync(file); } catch { return file; } };
const send = (message) => { writeSync(3, `${JSON.stringify({ nonce, ...message })}\n`); };
const fileOf = (id) => (typeof id === 'string' && !id.startsWith('\0') ? id.split('?')[0] : undefined);
const trackable = (file) => file !== undefined && isAbsolute(file) && !/[\\/]node_modules[\\/]/.test(file) && existsSync(file);

let vitest;
const tracked = new Map(); // real path -> SHA-256 of the content the table last saw
const hooked = new Map(); // real path -> SHA-256 of the raw source a transform hook saw during the current run
let configHashes = new Map(); // real path -> SHA-256, the configuration and what it imported
let graphUnreadable = false;

const hook = {
  name: 'testguard-warm-seen',
  enforce: 'pre',
  transform(code, id) {
    const file = fileOf(id);
    if (trackable(file)) hooked.set(real(file), sha(code));
    return null;
  },
};

/** Every file-backed module in every project's module graph: real path -> the hashes of the sources the graph holds a transform of. */
function graphModules() {
  const out = new Map();
  let readable = false;
  for (const project of vitest.projects ?? []) {
    const vite = project.vite;
    if (!vite) continue;
    const graphs = [vite.moduleGraph, ...Object.values(vite.environments ?? {}).map((environment) => environment?.moduleGraph)];
    for (const graph of graphs) {
      if (!(graph?.idToModuleMap instanceof Map)) continue;
      readable = true;
      for (const [id, mod] of graph.idToModuleMap) {
        const file = fileOf(id);
        if (!trackable(file)) continue;
        const path = real(file);
        if (!out.has(path)) out.set(path, new Set());
        for (const result of [mod.ssrTransformResult, mod.transformResult]) {
          const source = result?.map?.sourcesContent?.[0];
          if (typeof source === 'string') out.get(path).add(sha(source));
        }
      }
    }
  }
  graphUnreadable = !readable;
  return out;
}

function configFiles() {
  const files = new Set();
  const add = (file) => { if (typeof file === 'string' && file !== '') files.add(real(file)); };
  const configs = [vitest.vite?.config, ...(vitest.projects ?? []).map((project) => project.vite?.config)];
  for (const config of configs) {
    add(config?.configFile);
    for (const dependency of config?.configFileDependencies ?? []) add(dependency);
  }
  return files;
}

/**
 * vitest runs a global setup once, when the process starts, and its teardown when the process ends. A fresh
 * process per run gives every run its own setup; a warm process gives all its runs the one. State a setup
 * makes (a temp directory, a server, an environment variable) then outlives the run that a test may have
 * damaged. The process cannot tell, so a project with a global setup is always run fresh.
 */
function hasGlobalSetup() {
  const configs = [vitest.config, ...(vitest.projects ?? []).map((project) => project.config)];
  return configs.some((config) => [config?.globalSetup].flat().some((entry) => entry !== undefined && entry !== null && entry !== ''));
}

const hashAll = (files) => new Map([...files].map((file) => [file, diskHash(file)]));

function applyEnv(env) {
  const prev = new Map();
  for (const [key, value] of Object.entries(env ?? {})) {
    prev.set(key, Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined);
    process.env[key] = String(value);
  }
  return () => {
    for (const [key, value] of prev) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

async function start(words) {
  process.env.TESTGUARD_WARM_CHILD = '1';
  const request = createRequire(join(projectDir, 'package.json'));
  const vitestNode = await import(pathToFileURL(request.resolve('vitest/node')).href);
  const { options } = vitestNode.parseCLI([...words]);
  vitest = await vitestNode.createVitest('test', { ...options, watch: false, run: true }, { plugins: [hook] });
  await (vitest.standalone ? vitest.standalone() : vitest.init());
  configHashes = hashAll(configFiles());
  send({
    type: 'ready',
    version: vitest.version,
    vitestDir: real(dirname(request.resolve('vitest/package.json'))),
    configFiles: [...configHashes.keys()],
  });
}

function setBail(bail) {
  const n = bail ? 1 : 0;
  vitest.config.bail = n;
  for (const project of vitest.projects ?? []) if (project.config) project.config.bail = n;
}

async function run(request) {
  const { id, files = [], project = null, bail = false, outputFile, kindsFile, expect = null, env } = request;
  const refuse = (reason, extra = {}) => send({ id, ok: false, reason, ...extra });
  if (typeof outputFile !== 'string' || outputFile === '') return refuse('bad-request');

  if (hasGlobalSetup()) return refuse('global-setup', { gated: true });
  // The configuration was loaded once, at start. A change to it (or to a file it imported) cannot be picked up here.
  const configNow = hashAll(configHashes.keys());
  for (const [file, hash] of configHashes) if (configNow.get(file) !== hash) return refuse('config-changed', { detail: file });
  const targetReal = expect?.file ? real(expect.file) : undefined;
  if (targetReal !== undefined && configHashes.has(targetReal)) return refuse('config-target', { gated: true, detail: targetReal });

  let specs = await vitest.globTestSpecifications(files);
  if (project !== null) specs = specs.filter((spec) => spec.project?.name === project);
  if (files.length > 0 && specs.length === 0) return refuse('no-specifications', { detail: project ?? undefined });

  // 1. Hash every tracked module; drop and re-record the ones whose content changed.
  const invalidated = [];
  for (const [file, known] of [...tracked]) {
    const now = diskHash(file);
    if (now === known) continue;
    if (now === undefined) { tracked.delete(file); } else tracked.set(file, now);
    invalidated.push(file);
    if (!SKIP_INVALIDATION) vitest.invalidateFile(file);
  }
  // 2. The engine's own account of what it wrote must be what the disk holds.
  if (targetReal !== undefined && expect.sha256 !== diskHash(targetReal)) return refuse('target-changed', { detail: targetReal });
  // 3. What the graph holds a transform of must be the disk's content, before the run.
  const before = graphModules();
  if (graphUnreadable) return refuse('module-graph-unreadable');
  let verified = 0;
  for (const [file, sources] of before) {
    if (sources.size === 0) continue;
    const now = diskHash(file);
    for (const source of sources) if (source !== now) return refuse('stale-module', { detail: file });
    verified += 1;
  }

  hooked.clear();
  vitest.config.outputFile = outputFile;
  setBail(bail);
  const prevKinds = Object.prototype.hasOwnProperty.call(process.env, 'TESTGUARD_VITEST_KINDS') ? process.env.TESTGUARD_VITEST_KINDS : undefined;
  const restoreEnv = applyEnv(env);
  if (kindsFile) process.env.TESTGUARD_VITEST_KINDS = kindsFile; else delete process.env.TESTGUARD_VITEST_KINDS;

  const started = Date.now();
  try {
    await vitest.runTestSpecifications(specs);
  } finally {
    restoreEnv();
    if (prevKinds === undefined) delete process.env.TESTGUARD_VITEST_KINDS;
    else process.env.TESTGUARD_VITEST_KINDS = prevKinds;
  }
  const durationMs = Date.now() - started;

  // 4. After the run: the table learns the modules this run loaded, and nothing it vouched for changed under it.
  const after = graphModules();
  if (graphUnreadable) return refuse('module-graph-unreadable');
  for (const [file, known] of tracked) {
    if (diskHash(file) !== known) return refuse('disturbed', { detail: file });
  }
  for (const [file, sources] of after) {
    const now = diskHash(file);
    for (const source of sources) if (source !== now) return refuse('stale-module', { detail: file });
    if (hooked.has(file) && hooked.get(file) !== now) return refuse('disturbed', { detail: file });
    if (!tracked.has(file)) tracked.set(file, now);
  }
  send({ id, ok: true, durationMs, invalidated: invalidated.length, verified });
}

let chain = Promise.resolve();
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (line.trim() === '') continue;
    let request;
    try { request = JSON.parse(line); } catch { continue; }
    chain = chain.then(async () => {
      if (request.type === 'close') { try { await vitest?.close(); } catch {} process.exit(0); }
      if (request.type === 'run') {
        try { await run(request); } catch (error) { send({ id: request.id, ok: false, reason: 'error', detail: String(error?.message ?? error).slice(0, 500) }); }
      }
    });
  }
});
process.stdin.on('end', () => { chain.then(async () => { try { await vitest?.close(); } catch {} process.exit(0); }); });

try {
  await start(JSON.parse(process.env.TESTGUARD_WARM_WORDS ?? '[]'));
} catch (error) {
  send({ type: 'start-failed', detail: String(error?.message ?? error).slice(0, 500) });
  process.exit(1);
}
