import { createRequire } from 'node:module';
import { copyFileSync, existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { PreconditionError } from './worktree.mjs';
import { sha256 } from '../util/hash.mjs';

const normalize = (p) => String(p).split(sep).join('/');
const isNodeModule = (p) => /[\\/]node_modules[\\/]/.test(p);

const INTERNAL_OPTION_KEYS = new Set(['configFilePath', 'pathsBasePath', 'configFile']);
const PATH_OPTION_KEYS = new Set(['baseUrl', 'rootDir', 'outDir', 'outFile', 'declarationDir', 'tsBuildInfoFile', 'mapRoot', 'sourceRoot']);
const PATH_ARRAY_KEYS = new Set(['rootDirs', 'typeRoots']);

/**
 * Strip host-specific config metadata and make every path-valued compiler option
 * project-relative so `programDigest` is identical across scratch trees and directories.
 */
export function canonicalCompilerOptions(options, projectDir) {
  const realRoot = realpathSync(projectDir);
  const relPath = (value) => {
    if (typeof value !== 'string' || !isAbsolute(value)) return value;
    return normalize(relative(realRoot, value)) || '.';
  };
  const out = {};
  for (const key of Object.keys(options ?? {}).sort()) {
    if (INTERNAL_OPTION_KEYS.has(key) || options[key] === undefined) continue;
    const value = options[key];
    if (PATH_OPTION_KEYS.has(key)) {
      out[key] = relPath(value);
    } else if (PATH_ARRAY_KEYS.has(key) && Array.isArray(value)) {
      out[key] = value.map(relPath);
    } else if (key === 'paths' && value && typeof value === 'object') {
      const normalizedPaths = {};
      for (const pKey of Object.keys(value).sort()) {
        normalizedPaths[pKey] = Array.isArray(value[pKey]) ? value[pKey].map(relPath) : value[pKey];
      }
      out[key] = normalizedPaths;
    } else {
      out[key] = value;
    }
  }
  return out;
}

function formatTsDiagnostic(ts, diag, projectDir) {
  const msg = ts.flattenDiagnosticMessageText(diag.messageText, '\n');
  if (!diag.file || diag.start === undefined) return `error TS${diag.code}: ${msg}`;
  const { line, character } = diag.file.getLineAndCharacterOfPosition(diag.start);
  const rel = normalize(relative(projectDir, diag.file.fileName));
  return `${rel}(${line + 1},${character + 1}): error TS${diag.code}: ${msg}`;
}

/**
 * Create an in-process persistent TypeScript LanguageService typechecker using
 * the project's own installed `typescript` package. Returns null when only a
 * stub `tsc` CLI binary exists or when `tsconfig.json` uses `references`.
 */
export async function createLanguageServiceTypechecker({ projectDir, budgetMs = 120_000, dir, info, snapshot, dropOwner, clip, digestProgram, programFiles, JS_EXTENSIONS, TS_EXTENSIONS }) {
  // The compiler is the PROJECT's own, found from its directory, so no module in this repository names it: it is loaded
  // through the project-anchored require function, never through a computed import(). A computed specifier makes the import
  // closure of every claim that reaches this file indeterminate, and an indeterminate closure selects the claim for any change
  // anywhere (0.27.0: a one-line packaging change selected 195 of 404 claims and the scoped self-probe ran 25 minutes).
  // typescript is CommonJS, so require() returns the same object the import's default export was.
  let ts;
  try {
    ts = createRequire(join(projectDir, 'noop.js'))('typescript');
  } catch {
    return null;
  }
  if (typeof ts?.createLanguageService !== 'function' || typeof ts?.createDocumentRegistry !== 'function') {
    return null;
  }

  const realProject = realpathSync(projectDir);
  const tsconfigPath = join(realProject, 'tsconfig.json');
  const tsconfigRaw = readFileSync(tsconfigPath, 'utf8');
  const configRead = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
  if (configRead.error) {
    throw new PreconditionError(`--typecheck: tsc cannot read tsconfig.json (${clip(formatTsDiagnostic(ts, configRead.error, realProject), realProject)})`, 'typecheck-unavailable');
  }
  const parsed = ts.parseJsonConfigFileContent(configRead.config, ts.sys, realProject, undefined, tsconfigPath);
  if (parsed.errors?.length) {
    throw new PreconditionError(`--typecheck: tsc cannot read tsconfig.json (${clip(formatTsDiagnostic(ts, parsed.errors[0], realProject), realProject)})`, 'typecheck-unavailable');
  }
  if (parsed.projectReferences?.length) {
    return null;
  }

  const options = { ...parsed.options, noEmit: true };
  const rootNames = [...new Set(parsed.fileNames.map((f) => normalize(resolve(realProject, f))))];
  const version = String(ts.version ?? 'unknown');
  const flags = ['--noEmit', '-p', 'tsconfig.json', '--incremental', '--pretty', 'false'];
  const identity = { kind: 'tsc', args: flags };
  const checkJs = options.allowJs === true && options.checkJs === true;

  const snapshots = new Map();
  const dirtyFiles = new Set();

  const readSnapshot = (absPath) => {
    try { return readFileSync(absPath, 'utf8'); } catch { return undefined; }
  };

  const syncFile = (absPath) => {
    const key = normalize(absPath);
    const prev = snapshots.get(key);
    if (prev?.immutable) return;
    const text = readSnapshot(key);
    if (text === undefined) {
      if (prev) snapshots.set(key, { version: prev.version + 1, text: undefined, snap: undefined, immutable: false });
      return;
    }
    if (!prev) {
      snapshots.set(key, { version: 1, text, snap: ts.ScriptSnapshot.fromString(text), immutable: isNodeModule(key) });
      return;
    }
    if (prev.text !== text) {
      snapshots.set(key, { version: prev.version + 1, text, snap: ts.ScriptSnapshot.fromString(text), immutable: prev.immutable });
    }
  };

  let activeDeadline = Infinity;
  const isCanceled = () => Date.now() >= activeDeadline;
  const cancellationError = () => {
    if (typeof ts.OperationCanceledException === 'function') return new ts.OperationCanceledException();
    const err = new Error('OperationCanceled');
    err.name = 'OperationCanceledException';
    return err;
  };
  const isCancelErr = (err) => err?.name === 'OperationCanceledException'
    || (typeof ts.OperationCanceledException === 'function' && err instanceof ts.OperationCanceledException);

  const serviceHost = {
    getScriptFileNames: () => rootNames,
    getScriptVersion: (fileName) => {
      const key = normalize(fileName);
      if (!snapshots.has(key)) syncFile(key);
      return String(snapshots.get(key)?.version ?? 0);
    },
    getScriptSnapshot: (fileName) => {
      const key = normalize(fileName);
      if (!snapshots.has(key)) syncFile(key);
      return snapshots.get(key)?.snap;
    },
    getCurrentDirectory: () => realProject,
    getCompilationSettings: () => options,
    getDefaultLibFileName: (opts) => ts.getDefaultLibFilePath(opts),
    useCaseSensitiveFileNames: () => Boolean(ts.sys.useCaseSensitiveFileNames),
    getCancellationToken: () => ({
      isCancellationRequested: isCanceled,
      throwIfCancellationRequested: () => { if (isCanceled()) throw cancellationError(); },
    }),
    fileExists: (fileName) => ts.sys.fileExists(fileName),
    readFile: (fileName) => {
      const key = normalize(fileName);
      const cached = snapshots.get(key);
      if (cached?.immutable) return cached.text;
      return ts.sys.readFile(fileName);
    },
    readDirectory: ts.sys.readDirectory,
    directoryExists: ts.sys.directoryExists,
    getDirectories: ts.sys.getDirectories,
    realpath: ts.sys.realpath,
  };

  const registry = ts.createDocumentRegistry();
  const service = ts.createLanguageService(serviceHost, registry);

  const cleanup = () => {
    try { service.dispose(); } catch {}
    rmSync(dir, { recursive: true, force: true });
    dropOwner();
  };

  try {
    const started = Date.now();
    activeDeadline = budgetMs <= 0 ? 0 : started + budgetMs;
    let baseProgram;
    let listedLines;
    let program;
    let programDigest;
    let baseDiags;
    try {
      if (isCanceled()) throw cancellationError();
      baseProgram = service.getProgram();
      if (!baseProgram) {
        throw new PreconditionError('--typecheck: tsc could not create program', 'typecheck-unavailable');
      }
      listedLines = baseProgram.getSourceFiles().map((sf) => normalize(sf.fileName)).join('\n');
      program = programFiles(listedLines, projectDir);
      programDigest = digestProgram({
        listed: listedLines,
        projectDir,
        config: JSON.stringify({ compilerOptions: canonicalCompilerOptions(options, realProject) }),
        tsconfig: tsconfigRaw,
      });
      if (program.size === 0) {
        throw new PreconditionError('--typecheck: the tsconfig.json program contains no project file (a solution-style tsconfig with only references, or an include that matches nothing), so a type check could judge no fault. Point a tsconfig at the sources, or pass a command: --typecheck="<cmd>"', 'typecheck-unavailable');
      }

      baseDiags = ts.getPreEmitDiagnostics(baseProgram);
      if (isCanceled()) throw cancellationError();
    } catch (err) {
      if (isCancelErr(err)) {
        throw new PreconditionError(`--typecheck: the type check of the unmodified tree exceeded ${budgetMs}ms; raise --budget`, 'typecheck-timeout');
      }
      throw err;
    } finally {
      activeDeadline = Infinity;
    }
    const baselineMs = Date.now() - started;
    if (baseDiags.length > 0) {
      throw new PreconditionError(`--typecheck: the unmodified tree does not type-check, so no fault can be judged against it. First diagnostic: ${clip(formatTsDiagnostic(ts, baseDiags[0], realProject), realProject)}`, 'typecheck-red-baseline');
    }

    const baselinePayload = JSON.stringify({ version, programDigest, host: 'language-service' });
    writeFileSync(snapshot, baselinePayload);
    writeFileSync(info, baselinePayload);
    const snapshotted = () => existsSync(snapshot);
    const restore = () => {
      if (snapshotted()) copyFileSync(snapshot, info);
      else rmSync(info, { force: true });
    };

    const stats = { baselineMs, checks: 0, checkMs: 0 };

    return {
      spec: { commandHash: sha256(JSON.stringify(identity)), version, programDigest },
      stats,
      buildInfoFile: info,
      applicable(file) {
        const idx = file.lastIndexOf('.');
        const ext = idx === -1 ? '' : file.slice(idx).toLowerCase();
        const judged = TS_EXTENSIONS.has(ext) || (JS_EXTENSIONS.has(ext) && checkJs);
        return judged && program.has(normalize(file));
      },
      async check({ files, budgetMs: budget = budgetMs } = {}) {
        restore();
        const t0 = Date.now();
        activeDeadline = budget <= 0 ? 0 : t0 + budget;
        try {
          if (isCanceled()) {
            const durationMs = Date.now() - t0;
            stats.checks += 1;
            stats.checkMs += durationMs;
            return { status: 'timeout', durationMs };
          }
          if (Array.isArray(files) && files.length > 0) {
            const nextTargets = files.map((f) => normalize(resolve(realProject, f)));
            for (const f of dirtyFiles) syncFile(f);
            dirtyFiles.clear();
            for (const f of nextTargets) {
              syncFile(f);
              dirtyFiles.add(f);
            }
          } else {
            for (const key of snapshots.keys()) syncFile(key);
          }
          const prog = service.getProgram();
          const diags = prog ? ts.getPreEmitDiagnostics(prog) : [];
          const durationMs = Date.now() - t0;
          stats.checks += 1;
          stats.checkMs += durationMs;
          if (isCanceled() || durationMs > budget) {
            return { status: 'timeout', durationMs };
          }
          if (diags.length === 0) return { status: 'clean', durationMs };
          return {
            status: 'diagnostics',
            message: clip(formatTsDiagnostic(ts, diags[0], realProject), realProject),
            durationMs,
          };
        } catch (err) {
          if (isCancelErr(err)) {
            const durationMs = Date.now() - t0;
            stats.checks += 1;
            stats.checkMs += durationMs;
            return { status: 'timeout', durationMs };
          }
          throw err;
        } finally {
          activeDeadline = Infinity;
          for (const f of dirtyFiles) syncFile(f);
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
