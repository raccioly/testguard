import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { childScope, scratchRoot } from '../scratch-dir.mjs';
import { recordOwner } from '../clean/owner.mjs';
import { dirname, extname, join, relative, sep } from 'node:path';
import { registerChild } from './runners/lifecycle.mjs';
import { resolveRunner, splitCommandWords, terminateProcessTree, terminateAtBudget } from './runners/shared.mjs';
import { PreconditionError } from './worktree.mjs';
import { sha256 } from '../util/hash.mjs';
import { createLanguageServiceTypechecker } from './typecheck-worker.mjs';

/**
 * The type check: is a fault's replacement still a program its own compiler
 * accepts? A replacement that parses but breaks the types would have been
 * refused by the build, so a kill says only that the tests catch what the
 * compiler already catches, and a survivor is noise. Such a fault is
 * `fault-invalid` and costs no test run.
 *
 * The checker is the PROJECT's: its own `typescript`, resolved from the
 * project (or the node_modules linked into the scratch tree), never a bundled
 * compiler. TestGuard gains no dependency. A custom command is an argv, never
 * a shell string.
 *
 * One checker serves every fault of a worktree. `tsc --incremental` keeps a
 * build-info file; the unmodified tree's file is snapshotted once and put back
 * before and after every fault, so one fault's diagnostics (or its cached
 * program) can never reach the next. No state is shared between two checkers:
 * each owns a private directory under the scratch base.
 */

const TS_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts']);
const JS_EXTENSIONS = new Set(['.js', '.jsx', '.mjs', '.cjs']);
const OUTPUT_LIMIT = 1_048_576;
const DIAGNOSTIC = /^.*\berror TS\d+:.*$/m;

/** First `error TSxxxx` line of tsc output, or undefined. */
export function firstDiagnostic(output) {
  return DIAGNOSTIC.exec(output)?.[0].trim();
}

/** The first line worth showing from a custom command's output. */
function firstLine(output) {
  const lines = output.split('\n').map((l) => l.trim()).filter(Boolean);
  return lines.find((l) => /\berror\b/i.test(l)) ?? lines[0];
}

const clip = (text, cwd) => String(text ?? '').replaceAll(`${cwd}${sep}`, '').slice(0, 1024);

/** Run an argv with a budget; resolves with what happened, never rejects. */
function execute({ argv, cwd, budgetMs }) {
  const started = Date.now();
  const scope = childScope(); // the checker's own temp files (tsc's compile cache) go under the scratch dir too
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), { cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', env: { ...process.env, CI: '1', FORCE_COLOR: '0', NO_COLOR: '1', ...scope.env } });
      child.once('close', scope.dispose);
    } catch (error) {
      scope.dispose();
      resolve({ spawnError: error.message, output: '', durationMs: 0 });
      return;
    }
    registerChild(child, () => terminateProcessTree(child));
    let output = '';
    const take = (chunk) => { if (output.length < OUTPUT_LIMIT) output += chunk; };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    let timedOut = false;
    let spawnError;
    child.on('error', (error) => { spawnError = error.code === 'ENOENT' ? `${argv[0]}: command not found` : error.message; });
    const timer = setTimeout(() => { timedOut = true; terminateAtBudget(child); }, budgetMs);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, output, timedOut, spawnError, durationMs: Date.now() - started });
    });
  });
}

/**
 * Resolve and baseline the checker for one worktree. Throws
 * `PreconditionError` — naming the cause — when no checker can be established
 * or the unmodified tree does not pass it: a fault cannot be judged against a
 * tree that already fails, and a check that cannot run is never a skipped one.
 *
 * `command` is `''` for the project's own `tsc`, or an argv string.
 */
/** Whether the in-process TypeScript LanguageService worker is enabled (set TESTGUARD_TYPECHECK_WORKER=0 to disable). */
export const languageServiceEnabled = (env = process.env) => env.TESTGUARD_TYPECHECK_WORKER !== '0' && env.TESTGUARD_TYPECHECK_WORKER !== 'false';

export async function createTypechecker({ projectDir, command = '', budgetMs = 120_000, scratchBase, useLanguageService = languageServiceEnabled() }) {
  const custom = command.trim() !== '';
  let words;
  if (custom) {
    try { words = splitCommandWords(command, '--typecheck'); } catch (error) { throw new PreconditionError(error.message, 'typecheck-unavailable'); }
  }
  const base = scratchBase ?? scratchRoot();
  const dir = mkdtempSync(join(base, 'testguard-tc-'));
  const dropOwner = recordOwner(base, dir);
  const info = join(dir, 'build.tsbuildinfo');
  const snapshot = join(dir, 'baseline.tsbuildinfo');
  const cleanup = () => { rmSync(dir, { recursive: true, force: true }); dropOwner(); };
  try {
    let argv;
    let identity;
    let version;
    let checkJs = false;
    let program; // project-relative files tsc reads (the default command only)
    let programDigest; // what the compiler's answer is a function of (#293), the default command only
    if (custom) {
      argv = words;
      identity = { kind: 'custom', argv: words };
      const probe = await execute({ argv: [words[0], '--version'], cwd: projectDir, budgetMs: 15_000 });
      if (probe.spawnError) throw new PreconditionError(`--typecheck: ${probe.spawnError}`, 'typecheck-unavailable');
      // Best-effort identification: the command's own --version, plus the
      // project's typescript when it resolves (what such a command usually runs).
      // A checker that changes behavior under neither is not detected; --no-reuse.
      const own = probe.code === 0 ? probe.output.trim().split('\n')[0].slice(0, 32) : '';
      const ts = resolveRunner({ projectDir, pkg: 'typescript', bin: 'tsc' })?.version;
      version = [own, ts ? `typescript@${ts}` : ''].filter(Boolean).join('; ').slice(0, 64) || 'unknown';
    } else {
      if (!existsSync(join(projectDir, 'tsconfig.json'))) {
        throw new PreconditionError('--typecheck needs a tsconfig.json in the project, or a command: --typecheck="<cmd>"', 'typecheck-unavailable');
      }
      const inProcess = useLanguageService
        ? await createLanguageServiceTypechecker({ projectDir, budgetMs, dir, info, snapshot, dropOwner, clip, digestProgram, programFiles, JS_EXTENSIONS, TS_EXTENSIONS })
        : null;
      if (inProcess) return inProcess;
      const tsc = resolveRunner({ projectDir, pkg: 'typescript', bin: 'tsc' });
      if (!tsc) {
        throw new PreconditionError('--typecheck: the project\'s own typescript cannot be resolved (npm i -D typescript, or --node-modules <dir>), or pass a command: --typecheck="<cmd>"', 'typecheck-unavailable');
      }
      version = tsc.version;
      const flags = ['--noEmit', '-p', 'tsconfig.json', '--incremental', '--pretty', 'false'];
      identity = { kind: 'tsc', args: flags };
      argv = [...tsc.argv, ...flags, '--tsBuildInfoFile', info];
      // Does the project check its JavaScript? Asked of the compiler, which
      // knows `extends` and comments; never parsed here.
      const shown = await execute({ argv: [...tsc.argv, '--showConfig', '-p', 'tsconfig.json'], cwd: projectDir, budgetMs });
      let config;
      try { config = JSON.parse(shown.output); } catch { /* reported below */ }
      if (shown.timedOut || shown.spawnError || shown.code !== 0 || !config) {
        const cause = shown.timedOut ? `timed out after ${budgetMs}ms` : shown.spawnError ?? firstDiagnostic(shown.output) ?? firstLine(shown.output) ?? `exit ${shown.code}`;
        throw new PreconditionError(`--typecheck: tsc cannot read tsconfig.json (${clip(cause, projectDir)})`, 'typecheck-unavailable');
      }
      checkJs = config.compilerOptions?.allowJs === true && config.compilerOptions?.checkJs === true;
      // Which project files does the program actually contain? A `.ts` file the
      // tsconfig does not include is never read by tsc, so "clean" for it would
      // be a statement about nothing.
      const listed = await execute({ argv: [...tsc.argv, '--listFilesOnly', '-p', 'tsconfig.json'], cwd: projectDir, budgetMs });
      if (listed.timedOut || listed.spawnError || listed.code !== 0) {
        throw new PreconditionError(`--typecheck: tsc could not list the program's files (${clip(listed.spawnError ?? firstDiagnostic(listed.output) ?? firstLine(listed.output) ?? `exit ${listed.code}`, projectDir)})`, 'typecheck-unavailable');
      }
      program = programFiles(listed.output, projectDir);
      programDigest = digestProgram({ listed: listed.output, projectDir, config: shown.output, tsconfig: readFileSync(join(projectDir, 'tsconfig.json'), 'utf8') });
      if (program.size === 0) {
        throw new PreconditionError('--typecheck: the tsconfig.json program contains no project file (a solution-style tsconfig with only references, or an include that matches nothing), so a type check could judge no fault. Point a tsconfig at the sources, or pass a command: --typecheck="<cmd>"', 'typecheck-unavailable');
      }
    }

    const snapshotted = () => existsSync(snapshot);
    const restore = () => {
      if (snapshotted()) copyFileSync(snapshot, info);
      else rmSync(info, { force: true });
    };
    const judge = (ran) => {
      if (ran.timedOut) return { status: 'timeout' };
      if (ran.spawnError) throw new Error(`type check could not run: ${ran.spawnError}`);
      if (ran.code === 0) return { status: 'clean' };
      if (custom) {
        if (ran.code === null) throw new Error(`type check was killed by ${ran.signal}`);
        return { status: 'diagnostics', message: clip(firstLine(ran.output) ?? `exit ${ran.code}`, projectDir) };
      }
      const diagnostic = firstDiagnostic(ran.output);
      if (diagnostic && (ran.code === 1 || ran.code === 2)) return { status: 'diagnostics', message: clip(diagnostic, projectDir) };
      // tsc died without saying what is wrong with the program. That is not a
      // verdict about the fault, and it is never read as one.
      throw new Error(`type check exited ${ran.code ?? ran.signal} without a diagnostic: ${clip(ran.output.trim().split('\n').pop(), projectDir)}`);
    };

    const stats = { baselineMs: 0, checks: 0, checkMs: 0 };
    const base = await execute({ argv, cwd: projectDir, budgetMs });
    stats.baselineMs = base.durationMs;
    if (base.timedOut) throw new PreconditionError(`--typecheck: the type check of the unmodified tree exceeded ${budgetMs}ms; raise --budget`, 'typecheck-timeout');
    if (base.spawnError) throw new PreconditionError(`--typecheck: ${base.spawnError}`, 'typecheck-unavailable');
    let verdict;
    try { verdict = judge(base); } catch (error) { throw new PreconditionError(`--typecheck: ${error.message}`, 'typecheck-red-baseline'); }
    if (verdict.status !== 'clean') {
      throw new PreconditionError(`--typecheck: the unmodified tree does not type-check, so no fault can be judged against it. First diagnostic: ${verdict.message}`, 'typecheck-red-baseline');
    }
    if (existsSync(info)) copyFileSync(info, snapshot);

    return {
      spec: { commandHash: sha256(JSON.stringify(identity)), version, ...(programDigest ? { programDigest } : {}) },
      stats,
      /** Where the incremental state lives (the default command only), for tests and for anyone reading the scratch area. */
      buildInfoFile: custom ? undefined : info,
      applicable(file) {
        const ext = extname(file).toLowerCase();
        const judged = TS_EXTENSIONS.has(ext) || (JS_EXTENSIONS.has(ext) && checkJs);
        // A custom command cannot say which files it reads: only the extension is known.
        return judged && (custom || program.has(file.split(sep).join('/')));
      },
      /**
       * Type check the tree as it is NOW (the caller applied the fault).
       * `clean` | `diagnostics` (+ `message`) | `timeout`; throws when the
       * checker itself failed, which the caller reports as unverifiable.
       */
      async check({ budgetMs: budget = budgetMs } = {}) {
        restore();
        try {
          const ran = await execute({ argv, cwd: projectDir, budgetMs: budget });
          stats.checks++;
          stats.checkMs += ran.durationMs;
          return { ...judge(ran), durationMs: ran.durationMs };
        } finally {
          restore();
        }
      },
      cleanup,
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}

/** The project-relative files in `tsc --listFilesOnly` output: one absolute path per line, library files and all. */
export function programFiles(output, projectDir) {
  const roots = [...new Set([projectDir, realpathSync(projectDir)])];
  const files = new Set();
  for (const line of output.split('\n')) {
    const path = line.trim();
    for (const root of roots) {
      const rel = relative(root, path);
      if (rel && !rel.startsWith('..') && !rel.startsWith(sep) && !/^[A-Za-z]:/.test(rel) && !rel.split(sep).includes('node_modules')) files.add(rel.split(sep).join('/'));
    }
  }
  return files;
}

/**
 * `run.typecheck.programDigest` (#293): a type-check answer is a function of
 * the compiler, its options and the program's files, so a digest of the last
 * two lets a run carry or reuse a fault's recorded answer without checking the
 * fault again. Inputs: the project's tsconfig.json and the resolved
 * configuration `tsc --showConfig` printed (its `extends` chain included), and
 * every file `tsc --listFilesOnly` reports for the unmodified tree: a file in a
 * package by the package's name and version (as discovery hashes packages), any
 * other by its content. An ambient `.d.ts` that nothing imports is in the
 * program, so changing it changes the digest.
 */
export function digestProgram({ listed, projectDir, config = '', tsconfig = '' }) {
  const entries = new Set([`tsconfig ${sha256(tsconfig)}`, `config ${sha256(config)}`]);
  const root = realpathSync(projectDir);
  for (const line of listed.split('\n')) {
    const path = line.trim();
    if (!path) continue;
    const pkg = packageOf(path);
    if (pkg) { entries.add(`package ${pkg}`); continue; }
    let hash;
    try { hash = sha256(readFileSync(path, 'utf8')); } catch { hash = 'unreadable'; }
    const rel = relative(root, (() => { try { return realpathSync(path); } catch { return path; } })()).split(sep).join('/');
    entries.add(`file ${rel} ${hash}`);
  }
  return sha256([...entries].sort().join('\n'));
}

/** `name@version` of the package a path under node_modules belongs to, or undefined. */
function packageOf(path) {
  const parts = path.split(/[\\/]/);
  const at = parts.lastIndexOf('node_modules');
  if (at === -1 || at + 1 >= parts.length) return undefined;
  const name = parts[at + 1].startsWith('@') ? parts.slice(at + 1, at + 3).join('/') : parts[at + 1];
  const dir = parts.slice(0, at + 1 + name.split('/').length).join('/');
  let version = 'unknown';
  try { version = JSON.parse(readFileSync(join(dir || '/', 'package.json'), 'utf8')).version ?? 'unknown'; } catch { /* no manifest: by name alone */ }
  return `${name}@${version}`;
}

/**
 * Which evidence `run.typecheck` blocks may stand in for one another: the same
 * command, the same checker and, where both recorded one, the same program
 * (#293). A record from before the digest (0.24.0) has none: it may stand in,
 * and each of its faults is checked again once (`needsFaultRecheck`).
 */
export function sameTypecheck(recorded, current) {
  if (!recorded && !current) return true;
  if (!recorded || !current) return false;
  if (recorded.commandHash !== current.commandHash || recorded.version !== current.version) return false;
  if (recorded.programDigest && current.programDigest) return recorded.programDigest === current.programDigest;
  return true;
}

/** Must a recorded type-check answer be checked again, fault by fault? Only when the digest cannot vouch for it. */
export const needsFaultRecheck = (recorded, current) => !(recorded?.programDigest && current?.programDigest && recorded.programDigest === current.programDigest);
