import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLanguageServiceTypechecker } from '../src/probe/typecheck-worker.mjs';
import { PreconditionError } from '../src/probe/precondition-error.mjs';

const dirs = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true }); });

function stubTsProject({ diagOnContent = null, references = false } = {}) {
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
};
exports.ScriptSnapshot = { fromString: (s) => ({ getText: (a, b) => s.slice(a, b), getLength: () => s.length, getChangeRange: () => undefined }) };
exports.flattenDiagnosticMessageText = (m) => String(m);
exports.getDefaultLibFilePath = () => '';
exports.readConfigFile = (p, read) => ({ config: JSON.parse(read(p)) });
exports.parseJsonConfigFileContent = () => ({ options: { strict: true }, fileNames: [${JSON.stringify(join(projectDir, 'src', 'a.ts'))}], projectReferences: ${references ? '[{ path: "./sub" }]' : 'undefined'}, errors: [] });
exports.createDocumentRegistry = () => ({});
exports.createLanguageService = (host) => ({
  getProgram: () => ({
    getSourceFiles: () => host.getScriptFileNames().map((fileName) => {
      const snap = host.getScriptSnapshot(fileName);
      const text = snap ? snap.getText(0, snap.getLength()) : '';
      return { fileName, text };
    }),
  }),
  dispose: () => {},
});
exports.getPreEmitDiagnostics = (prog) => {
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
});
