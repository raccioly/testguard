import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyContent, applyFault } from '../src/probe/inject.mjs';
import { handle } from '../src/mcp/server.mjs';
import { validate } from '../spec/lib/validate.mjs';
import { parseReport as parsePyReport } from '../src/probe/runners/python.mjs';
import { parseReport as parseSharedReport } from '../src/probe/runners/shared.mjs';
import { parseModuleSource } from '../src/probe/imports.mjs';
import { pyImports, pyModuleName, pyPatches } from '../src/probe/pyimports.mjs';
import { REACHES_WITHOUT_IMPORT, setupFilesOf } from '../src/probe/escalation-scope.mjs';
import { createReport } from '../src/probe/runners/node/report.mjs';

const dirs = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true }); });
const mk = (prefix = 'tg-p1-') => { const d = mkdtempSync(join(tmpdir(), prefix)); dirs.push(d); return d; };

describe('Phase 1 security and correctness regressions', () => {
  it('inject.mjs rejects symlinks escaping projectDir', () => {
    const root = mk();
    const outside = mk('tg-out-');
    const secret = join(outside, 'secret.js');
    writeFileSync(secret, 'export const x = 1;\n');
    mkdirSync(join(root, 'src'), { recursive: true });
    symlinkSync(secret, join(root, 'src/leak.js'));
    expect(() => applyContent(root, 'src/leak.js', 'hacked')).toThrow(/outside project directory/);
    expect(() => applyFault(root, { id: 'F1', file: 'src/leak.js', find: 'x = 1', replace: 'x = 2' })).toThrow(/outside project directory/);
    expect(readFileSync(secret, 'utf8')).toBe('export const x = 1;\n');
  });

  it('MCP server enforces JSON-RPC 2.0, rejects null id and invalid args, and blocks git - refs', () => {
    expect(handle({ method: 'ping', id: 1 }).error.code).toBe(-32600);
    expect(handle({ jsonrpc: '2.0', method: 'ping', id: null }).error.code).toBe(-32600);
    expect(handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'testguard_brief', arguments: { max: -5 } } }).error.code).toBe(-32602);
    const badSince = handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'testguard_claims', arguments: { since: '--output=/tmp/x' } } });
    expect(badSince.result.isError).toBe(true);
    expect(badSince.result.content[0].text).toMatch(/cannot start with -/);
  });

  it('wilson validation rejects fabricated non-null p when n === 0', () => {
    const doc = {
      schemaVersion: 1,
      tool: { name: 'testguard', version: '0.26.7' },
      confidence: 0.95,
      buckets: { empty: { n: 0, positives: 0, p: 0.99, ci: [0, 1] } },
    };
    const res = validate('calibration', doc);
    expect(res.ok).toBe(false);
  });

  it('python parseReport never classifies assertion kills mentioning TimeoutError as timeouts', () => {
    const r = parsePyReport({
      tests: [{ id: 'test_a.py::test_timeout_msg', outcome: 'failed', failureKind: 'assertion', exceptionType: 'AssertionError', message: 'AssertionError: expected "timed out" / TimeoutError' }],
      collectionErrors: [],
    }, 10);
    expect(r.timeouts).toBe(0);
    expect(r.run.assertionFailures).toBe(1);
    expect(r.run.outcome).toBe('fail');
  });

  it('shared parseReport handles null / non-array testResults without throwing TypeError', () => {
    const r = parseSharedReport(null, 5);
    expect(r.run.outcome).toBe('error');
    expect(r.loadMessage).toMatch(/no `testResults` array/);
  });

  it('imports.mjs handles JSX apostrophes, regex in template expressions, export default barrel, and CJS namespace member exports', () => {
    const jsx = parseModuleSource("import { x } from './x';\nexport const C = () => <p>It's fine</p>;\n", { jsx: true });
    expect(jsx.runtime).toContain('./x');

    const tpl = parseModuleSource("const s = `${x.replace(/\"/g, '')}`; export const y = 1;\n");
    expect(tpl.explicit.has('y')).toBe(true);

    const def = parseModuleSource("import target from './target.mjs';\nexport default target;\n");
    expect(def.explicit.get('default')).toEqual([{ kind: 'remote', specifier: './target.mjs', imported: 'default' }]);

    const cjs = parseModuleSource("const m = require('./m');\nexports.foo = m.bar;\n");
    expect(cjs.explicit.get('foo')).toEqual([{ kind: 'remote', specifier: './m', imported: 'bar' }]);
  });

  it('pyimports supports PEP 420 namespace packages and strips comments/docstrings', () => {
    const dir = mk();
    mkdirSync(join(dir, 'src/pkg/sub'), { recursive: true });
    writeFileSync(join(dir, 'src/pkg/sub/mod.py'), 'x = 1\n');
    expect(pyModuleName(dir, 'src/pkg/sub/mod.py').dotted).toBe('pkg.sub.mod');
    expect(pyImports('"""\nimport fake_doc\n"""\n# import fake_comment\nimport real_mod\n')).toEqual(['real_mod']);
    expect(pyPatches('# patch("pkg.mod")\n', { dotted: 'pkg.mod' }).whole).toEqual([]);
  });

  it('escalation-scope ignores RegExp.exec() and unrelated config paths', () => {
    expect(REACHES_WITHOUT_IMPORT.test('const m = /foo/.exec(line);')).toBe(false);
    expect(REACHES_WITHOUT_IMPORT.test('exec("rm")')).toBe(true);
    const dir = mk();
    writeFileSync(join(dir, 'vitest.config.mjs'), "import seq from './seq.mjs';\nexport default { test: { sequence: { sequencer: seq }, setupFiles: ['./setup.mjs'] } };\n");
    writeFileSync(join(dir, 'seq.mjs'), 'export default class {}\n');
    writeFileSync(join(dir, 'setup.mjs'), 'globalThis.x = 1;\n');
    expect(setupFilesOf(dir)).toEqual(['setup.mjs', 'vitest.config.mjs']);
  });

  it('node:test report accumulator keeps concurrent files separate', () => {
    const r = createReport({ projectDir: '/p', version: process.versions.node });
    r.accept({ type: 'test:start', data: { name: 'suite A', nesting: 0, file: '/p/a.test.mjs' } });
    r.accept({ type: 'test:start', data: { name: 'suite B', nesting: 0, file: '/p/b.test.mjs' } });
    r.accept({ type: 'test:start', data: { name: 'sub A', nesting: 1, file: '/p/a.test.mjs' } });
    r.accept({ type: 'test:fail', data: { name: 'sub A', nesting: 1, file: '/p/a.test.mjs', details: { error: { failureType: 'testCodeFailure', cause: { code: 'ERR_ASSERTION' } } } } });
    r.accept({ type: 'test:pass', data: { name: 'suite B', nesting: 0, file: '/p/b.test.mjs' } });
    r.accept({ type: 'test:fail', data: { name: 'suite A', nesting: 0, file: '/p/a.test.mjs', details: { type: 'suite', error: { failureType: 'subtestsFailed' } } } });
    const out = r.finish([{ file: 'a.test.mjs', pid: 1, version: process.versions.node }]);
    expect(out.cases[0].name).toBe('suite A > sub A');
  });
});
