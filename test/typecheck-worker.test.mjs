import { afterEach, describe, expect, it } from 'vitest';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalCompilerOptions, createLanguageServiceTypechecker } from '../src/probe/typecheck-worker.mjs';
import { createTypechecker, digestProgram, languageServiceEnabled, programFiles } from '../src/probe/typecheck.mjs';
import { PreconditionError } from '../src/probe/precondition-error.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE_TS_MODULES = join(REPO_ROOT, 'fixtures', 'known-answer-typescript', 'node_modules');

const dirs = [];
afterEach(() => {
  delete process.env.TESTGUARD_TYPECHECK_WORKER;
  while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true });
});

function stubTsProject({ diagOnContent = null, references = false, hostCapture = null } = {}) {
  const projectDir = realpathSync(mkdtempSync(join(tmpdir(), 'tg-tc-worker-')));
  const tcDir = mkdtempSync(join(tmpdir(), 'tg-tc-info-'));
  dirs.push(projectDir, tcDir);
  mkdirSync(join(projectDir, 'src'), { recursive: true });
  mkdirSync(join(projectDir, 'node_modules', 'typescript'), { recursive: true });
  writeFileSync(join(projectDir, 'src', 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(projectDir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true }, include: ['src/**/*.ts'] }));
  writeFileSync(join(projectDir, 'node_modules', 'typescript', 'package.json'), JSON.stringify({ name: 'typescript', version: '5.5.0', main: 'index.js' }));
  writeFileSync(join(projectDir, 'node_modules', 'typescript', 'index.js'), `
const fs = require('node:fs');
exports.version = '5.5.0';
exports.sys = {
  readFile: (p) => fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : undefined,
  fileExists: (p) => fs.existsSync(p),
  directoryExists: (p) => fs.existsSync(p),
  getDirectories: () => [],
  readDirectory: () => [],
  realpath: (p) => fs.realpathSync(p),
  useCaseSensitiveFileNames: true,
};
exports.ScriptSnapshot = { fromString: (s) => ({ getText: (a, b) => s.slice(a, b), getLength: () => s.length, getChangeRange: () => undefined }) };
exports.flattenDiagnosticMessageText = (m) => String(m);
exports.getDefaultLibFilePath = () => '';
exports.readConfigFile = (p, read) => ({ config: JSON.parse(read(p)) });
exports.parseJsonConfigFileContent = () => ({ options: { strict: true, configFilePath: ${JSON.stringify(join(projectDir, 'tsconfig.json'))} }, fileNames: [${JSON.stringify(join(projectDir, 'src', 'a.ts'))}], projectReferences: ${references ? '[{ path: "./sub" }]' : 'undefined'}, errors: [] });
exports.createDocumentRegistry = () => ({});
exports.createLanguageService = (host) => {
  globalThis.__tgHostKeys = Object.keys(host);
  return {
    getProgram: () => ({
      getSourceFiles: () => host.getScriptFileNames().map((fileName) => {
        const snap = host.getScriptSnapshot(fileName);
        const text = snap ? snap.getText(0, snap.getLength()) : '';
        return { fileName, text };
      }),
    }),
    dispose: () => {},
  };
};
exports.getPreEmitDiagnostics = (prog) => {
  globalThis.__tgDiagRuns = (globalThis.__tgDiagRuns ?? 0) + 1;
  const hit = prog.getSourceFiles().find((f) => ${diagOnContent ? `f.text.includes(${JSON.stringify(diagOnContent)})` : 'false'});
  if (!hit) return [];
  return [{ code: 2322, messageText: 'Type mismatch', file: { fileName: hit.fileName, getLineAndCharacterOfPosition: () => ({ line: 0, character: 0 }) }, start: 0 }];
};
`);
  return {
    projectDir,
    dir: tcDir,
    info: join(tcDir, 'tsbuildinfo'),
    snapshot: join(tcDir, 'baseline.tsbuildinfo'),
    dropOwner: () => {},
    clip: (s) => s,
    digestProgram: () => 'digest-1',
    programFiles: () => new Set(['src/a.ts']),
    JS_EXTENSIONS: new Set(['.js', '.mjs', '.cjs', '.jsx']),
    TS_EXTENSIONS: new Set(['.ts', '.mts', '.cts', '.tsx']),
    hostCapture,
  };
}

describe('createLanguageServiceTypechecker', () => {
  it('throws typecheck-red-baseline when baseline has diagnostics', async () => {
    const args = stubTsProject({ diagOnContent: 'a = 1' });
    await expect(createLanguageServiceTypechecker(args)).rejects.toMatchObject({ kind: 'typecheck-red-baseline' });
  });

  it('returns null for composite projectReferences tsconfig so tsc CLI handles it', async () => {
    const args = stubTsProject({ references: true });
    expect(await createLanguageServiceTypechecker(args)).toBeNull();
  });

  it('detects diagnostics when fault is injected and clears again after restore', async () => {
    const args = stubTsProject({ diagOnContent: 'BROKEN' });
    const checker = await createLanguageServiceTypechecker(args);
    expect(checker).not.toBeNull();
    expect(checker.applicable('src/a.ts')).toBe(true);
    expect(globalThis.__tgHostKeys).toContain('useCaseSensitiveFileNames');
    try {
      writeFileSync(join(args.projectDir, 'src', 'a.ts'), 'export const a = BROKEN;\n');
      const bad = await checker.check({ files: ['src/a.ts'] });
      expect(bad.status).toBe('diagnostics');
      expect(bad.message).toContain('TS2322');

      writeFileSync(join(args.projectDir, 'src', 'a.ts'), 'export const a = 1;\n');
      const ok = await checker.check({ files: ['src/a.ts'] });
      expect(ok.status).toBe('clean');
    } finally {
      checker.cleanup();
    }
  });

  it('canonicalCompilerOptions drops configFilePath/pathsBasePath and makes path options project-relative', () => {
    const d1 = realpathSync(mkdtempSync(join(tmpdir(), 'tg-canon-a-')));
    const d2 = realpathSync(mkdtempSync(join(tmpdir(), 'tg-canon-b-')));
    dirs.push(d1, d2);
    const makeOpts = (d) => ({
      strict: true,
      configFilePath: join(d, 'tsconfig.json'),
      pathsBasePath: d,
      baseUrl: d,
      outDir: join(d, 'dist'),
      rootDir: join(d, 'src'),
      typeRoots: [join(d, 'node_modules', '@types')],
      paths: { '@/*': ['src/*'] },
    });
    expect(canonicalCompilerOptions(makeOpts(d1), d1)).toEqual(canonicalCompilerOptions(makeOpts(d2), d2));
    expect(canonicalCompilerOptions(makeOpts(d1), d1).configFilePath).toBeUndefined();
    expect(canonicalCompilerOptions(makeOpts(d1), d1).pathsBasePath).toBeUndefined();
    expect(canonicalCompilerOptions(makeOpts(d1), d1).outDir).toBe('dist');
  });

  it('real TypeScript LanguageService gives identical programDigest for the same project in two different directories', async () => {
    const makeRealProject = (prefix) => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
      dirs.push(dir);
      mkdirSync(join(dir, 'src'), { recursive: true });
      writeFileSync(join(dir, 'src', 'util.ts'), 'export const add = (a: number, b: number): number => a + b;\n');
      writeFileSync(join(dir, 'src', 'main.ts'), "import { add } from '@/util';\nexport const result = add(1, 2);\n");
      writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({
        compilerOptions: {
          target: 'es2022',
          module: 'esnext',
          moduleResolution: 'bundler',
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          types: [],
          baseUrl: '.',
          paths: { '@/*': ['src/*'] },
          rootDir: 'src',
          outDir: 'dist',
        },
        include: ['src/**/*.ts'],
      }));
      symlinkSync(FIXTURE_TS_MODULES, join(dir, 'node_modules'), 'dir');
      return dir;
    };

    const dirA = makeRealProject('tg-real-ts-a-');
    const dirB = makeRealProject('tg-real-ts-b-');
    const tcA = await createTypechecker({ projectDir: dirA, useLanguageService: true });
    const tcB = await createTypechecker({ projectDir: dirB, useLanguageService: true });
    try {
      expect(tcA.spec.programDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(tcA.spec.programDigest).toBe(tcB.spec.programDigest);
    } finally {
      tcA.cleanup();
      tcB.cleanup();
    }
  });

  it('check() and baseline honor budgetMs so typecheck-timeout fires', async () => {
    const args1 = stubTsProject();
    await expect(createLanguageServiceTypechecker({ ...args1, budgetMs: 0 })).rejects.toMatchObject({ kind: 'typecheck-timeout' });

    const args2 = stubTsProject();
    const checker = await createLanguageServiceTypechecker({ ...args2, budgetMs: 5000 });
    try {
      const before = globalThis.__tgDiagRuns ?? 0;
      const res = await checker.check({ files: ['src/a.ts'], budgetMs: 0 });
      expect(res.status).toBe('timeout');
      // An exhausted budget is refused before any type-check work starts.
      expect(globalThis.__tgDiagRuns ?? 0).toBe(before);
    } finally {
      checker.cleanup();
    }
  });

  it('TESTGUARD_TYPECHECK_WORKER=0 disables the in-process LanguageService worker', () => {
    expect(languageServiceEnabled({})).toBe(true);
    expect(languageServiceEnabled({ TESTGUARD_TYPECHECK_WORKER: '0' })).toBe(false);
    expect(languageServiceEnabled({ TESTGUARD_TYPECHECK_WORKER: 'false' })).toBe(false);
  });
});
