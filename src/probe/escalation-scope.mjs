// Which tests an escalation run asks (#261, GATE-SEMANTICS.md rule 5, "Escalation scope").
//
// Escalation re-runs a survivor against the wider suite to name the undeclared
// tests that kill it. A test whose import closure does not contain the faulted
// file cannot run its code, so it cannot kill the fault; running it only costs
// time. The scope keeps the tests that can: the declared defenders, every test
// whose closure holds the target, and every test that could reach the target
// without importing it. Anything this module cannot place makes the scope the
// whole suite. Escalation never upgrades a verdict, so a test left out can only
// make the record name fewer undeclared killers, never change what survived.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { extname, isAbsolute, join, resolve } from 'node:path';
import { projectImportResolver } from './rank.mjs';

/** Why the scope is the whole suite. */
export const SCOPE_FALLBACKS = Object.freeze(['closure-indeterminate', 'non-js-test', 'target-not-js', 'runner-command', 'setup-reaches-target']);

const JS_EXTENSIONS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts']);
const isJs = (file) => JS_EXTENSIONS.has(extname(file));

/**
 * A module that can reach a file without importing it: it starts a process, a
 * worker or a VM, reads source from disk, resolves a path at run time, or
 * evaluates text. A test whose closure holds one of these might execute the
 * target (a test that runs the command line) or assert on its text, so it is
 * kept. Over-inclusion is the safe side: it costs a run, never an answer.
 */
export const REACHES_WITHOUT_IMPORT = /\b(?:child_process|worker_threads|node:cluster|node:vm|execa|cross-spawn|createRequire|require\.resolve|import\.meta\.glob)\b|\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync|fork|readFile|readFileSync|readdir|readdirSync|createReadStream|glob|globSync|eval|Worker)\s*\(|new\s+Function\b/;

/**
 * The scope of one escalation.
 *
 * `closureOf(file)` returns `{ complete, files }` (project-relative); `sourceOf(file)`
 * returns a project file's text or undefined. Both are injected so the rule
 * stays pure and testable.
 */
export function escalationScope({ target, tests, defenders, closureOf, sourceOf, setupFiles = [], commandRunner = false }) {
  const declared = new Set(defenders);
  const broader = tests.filter((test) => !declared.has(test));
  // `ran` and `skipped` count the tests beyond the declared defenders: the ones escalation adds.
  const whole = (fallback, why) => ({ tests: [...tests], ran: broader.length, skipped: 0, skippedTests: [], fallback, ...(why ? { why } : {}) });
  if (commandRunner) return whole('runner-command');
  if (!isJs(target)) return whole('target-not-js');
  const reaches = (closure) => closure.files.includes(target) || closure.files.some((file) => REACHES_WITHOUT_IMPORT.test(sourceOf(file) ?? ''));

  // What the runner loads before every test (setup files, the configuration) runs for all of them.
  for (const file of setupFiles) {
    const closure = closureOf(file);
    if (!closure.complete) return whole('closure-indeterminate', file);
    if (reaches(closure)) return whole('setup-reaches-target', file);
  }

  const kept = [];
  const skippedTests = [];
  for (const test of tests) {
    if (!isJs(test)) return whole('non-js-test', test);
    if (declared.has(test)) { kept.push(test); continue; }
    const closure = closureOf(test);
    if (!closure.complete) return whole('closure-indeterminate', test);
    (reaches(closure) ? kept : skippedTests).push(test);
  }
  return { tests: kept, ran: kept.length - kept.filter((test) => declared.has(test)).length, skipped: skippedTests.length, skippedTests };
}

const CONFIG_NAMES = /^(?:vitest|vite|jest)\.(?:config|workspace)\.[cm]?[jt]s$|^vitest\.config\.[cm]?[jt]s$/;
const PATH_LITERAL = /['"`]((?:<rootDir>\/|\.{1,2}\/|\/)?[\w@.\-/]+\.(?:[cm]?[jt]sx?))['"`]/g;

/**
 * The files a runner loads before every test: its configuration, and the
 * script paths that configuration (or the `jest` key of package.json) names, such as
 * `setupFiles` and `globalSetup`. Path-like strings are taken as they stand;
 * a string that is not a file is ignored.
 */
export function setupFilesOf(projectDir) {
  const found = new Set();
  const read = (rel) => { try { return readFileSync(join(projectDir, rel), 'utf8'); } catch { return ''; } };
  let names = [];
  try { names = readdirSync(projectDir).filter((name) => CONFIG_NAMES.test(name)); } catch { return []; }
  const texts = names.map((name) => ({ name, text: read(name) }));
  // package.json names runner setup only under its `jest` key; its `main`, `exports` and `imports` are entry points, not code that runs before every test.
  let jestKey = '';
  try { jestKey = JSON.stringify(JSON.parse(read('package.json')).jest ?? ''); } catch { /* not JSON: no setup to find */ }
  texts.push({ name: 'package.json', text: jestKey });
  for (const { name, text } of texts) {
    if (name !== 'package.json') found.add(name);
    for (const match of text.matchAll(PATH_LITERAL)) {
      const spec = match[1].replace(/^<rootDir>\//, '');
      const rel = isAbsolute(spec) ? null : spec.replace(/^\.\//, '');
      if (rel && isJs(rel) && existsSync(resolve(projectDir, rel))) found.add(rel);
    }
  }
  return [...found].sort();
}

/** The scope of an escalation in `projectDir`: import closures from the project's own resolver. */
export function computeEscalationScope({ projectDir, target, tests, defenders, commandRunner = false }) {
  if (commandRunner || !isJs(target)) return escalationScope({ target, tests, defenders, closureOf: () => ({ complete: false, files: [] }), sourceOf: () => undefined, commandRunner });
  const resolver = projectImportResolver(projectDir);
  const cache = new Map();
  const closureOf = (file) => {
    if (!cache.has(file)) {
      const result = resolver.closure([join(projectDir, file)]);
      cache.set(file, { complete: result.status === 'complete', files: result.files });
    }
    return cache.get(file);
  };
  const sources = new Map();
  const sourceOf = (file) => {
    if (!sources.has(file)) { try { sources.set(file, readFileSync(join(projectDir, file), 'utf8')); } catch { sources.set(file, undefined); } }
    return sources.get(file);
  };
  return escalationScope({ target, tests, defenders, closureOf, sourceOf, setupFiles: setupFilesOf(projectDir) });
}
