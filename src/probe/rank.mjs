import { readFileSync, existsSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve, extname, sep } from 'node:path';
import { filesOf } from '../util/glob.mjs';
import { parseJsonc } from '../util/jsonc.mjs';
import { createImportResolver } from './imports.mjs';
import { readConfigAliases, readJestModuleNameMapper } from './alias-config.mjs';
import { pyBlastRadius } from './pyimports.mjs';

const aliasCache = new Map();

/**
 * Alias rules for a project: tsconfig/jsconfig `compilerOptions.paths` (with
 * `baseUrl`, following a relative `extends` a few levels, and every
 * `references[].path` — Vite projects keep `paths` in `tsconfig.app.json`),
 * vite/vitest `resolve.alias` and Jest `moduleNameMapper` read as text, and package.json `imports`. Bare
 * specifiers that match no rule are ignored, as documented.
 */
function loadAliasContext(projectDir) {
  if (aliasCache.has(projectDir)) return aliasCache.get(projectDir);
  const rules = [];
  const configFiles = new Set();
  const toRule = (pattern, targets, base) => {
    const [prefix, suffix = ''] = pattern.split('*');
    rules.push({ prefix, suffix, wildcard: pattern.includes('*'), targets: targets.map((t) => resolve(base, t)) });
  };

  // Every tsconfig in the chain: the root, what it extends, what it references.
  const seen = new Set();
  const queue = ['tsconfig.json', 'jsconfig.json'].map((f) => join(projectDir, f)).filter(existsSync).slice(0, 1);
  while (queue.length && seen.size < 12) {
    const cfgPath = queue.shift();
    if (seen.has(cfgPath) || !existsSync(cfgPath)) continue;
    seen.add(cfgPath);
    configFiles.add(cfgPath);
    let cfg;
    try {
      cfg = parseJsonc(readFileSync(cfgPath, 'utf8'));
    } catch {
      // A config tsc may accept but this reader cannot parse: its `paths` are
      // unknown, so any bare specifier MAY be aliased. Same catch-all, no
      // target, as an unreadable Vite or Jest map (#330): never a silent drop.
      rules.push({ prefix: '', suffix: '', wildcard: true, targets: [], opaque: true, configFile: cfgPath });
      continue;
    }
    const co = cfg.compilerOptions ?? {};
    if (co.paths) {
      const base = co.baseUrl !== undefined ? resolve(dirname(cfgPath), co.baseUrl) : dirname(cfgPath);
      for (const [pattern, targets] of Object.entries(co.paths)) if (Array.isArray(targets)) toRule(pattern, targets, base);
    }
    const ext = typeof cfg.extends === 'string' && cfg.extends.startsWith('.') ? cfg.extends : null;
    if (ext) queue.push(resolve(dirname(cfgPath), ext.endsWith('.json') ? ext : ext + '.json'));
    for (const ref of Array.isArray(cfg.references) ? cfg.references : []) {
      if (typeof ref?.path !== 'string') continue;
      const p = resolve(dirname(cfgPath), ref.path);
      queue.push(p.endsWith('.json') ? p : join(p, 'tsconfig.json'));
    }
  }

  // vite / vitest config `resolve.alias` (and vitest `test.alias`), read from
  // the config's tokens by a closed path-expression grammar (alias-config.mjs,
  // #264). An alias whose value is not evaluable keeps its key with no target:
  // its specifiers resolve to nothing and the closure that uses them is
  // indeterminate. An alias map that cannot be read at all adds a rule that
  // matches every bare specifier, with no target, for the same reason.
  for (const f of ['vitest.config.ts', 'vitest.config.mts', 'vitest.config.js', 'vitest.config.mjs', 'vite.config.ts', 'vite.config.mts', 'vite.config.js', 'vite.config.mjs']) {
    const path = join(projectDir, f);
    if (!existsSync(path)) continue;
    configFiles.add(path);
    const { rules: aliases, opaque } = readConfigAliases(readFileSync(path, 'utf8'), { configFile: path, projectDir });
    for (const { key, target } of aliases) {
      if (!key || target === undefined) continue; // a package substitution: outside the project, like any package
      rules.push({ prefix: key, suffix: '', wildcard: false, targets: target ? [target] : [] });
      rules.push({ prefix: key.endsWith('/') ? key : key + '/', suffix: '', wildcard: true, targets: target ? [join(target, '*')] : [] });
    }
    if (opaque) rules.push({ prefix: '', suffix: '', wildcard: true, targets: [], opaque: true });
  }

  // Jest `moduleNameMapper` (#334): jest.config.* and package.json#jest, read
  // as text. What cannot be read adds the same catch-all, with no target.
  const addJest = ({ rules: mapped, opaque }) => {
    rules.push(...mapped);
    if (opaque) rules.push({ prefix: '', suffix: '', wildcard: true, targets: [], opaque: true });
  };
  for (const f of ['js', 'mjs', 'cjs', 'ts', 'cts', 'json'].map((ext) => `jest.config.${ext}`)) {
    const path = join(projectDir, f);
    if (!existsSync(path)) continue;
    configFiles.add(path);
    addJest(readJestModuleNameMapper(readFileSync(path, 'utf8'), { projectDir, json: f.endsWith('.json') }));
  }

  const pkgPath = join(projectDir, 'package.json');
  if (existsSync(pkgPath)) {
    configFiles.add(pkgPath);
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
      if (pkg.jest !== undefined) addJest(readJestModuleNameMapper(JSON.stringify(pkg.jest), { projectDir, json: true }));
    } catch {}
    try {
      const imports = JSON.parse(readFileSync(pkgPath, 'utf8')).imports ?? {};
      for (const [pattern, target] of Object.entries(imports)) {
        const t = typeof target === 'string' ? target : target?.default ?? target?.import ?? target?.node;
        if (typeof t === 'string' && t.startsWith('.')) toRule(pattern, [t], projectDir);
      }
    } catch {}
  }
  const context = { rules, configFiles: [...configFiles].map((file) => realpathSync(file)) };
  aliasCache.set(projectDir, context);
  return context;
}

/** The tsconfig/jsconfig files (project-relative) the alias reader could not parse; any bare specifier is indeterminate because of them (#330). */
export function unreadableAliasConfigs(projectDir) {
  const files = loadAliasContext(projectDir).rules.filter((rule) => rule.opaque && rule.configFile).map((rule) => relative(projectDir, rule.configFile).split(sep).join('/'));
  return [...new Set(files)].sort();
}

/** The files the alias rules were read from (absolute, real paths). */
export function aliasConfigFiles(projectDir) {
  return loadAliasContext(projectDir).configFiles;
}

export function loadAliases(projectDir) {
  return loadAliasContext(projectDir).rules;
}

/** Absolute candidate bases an aliased specifier could mean, or [] if it matches no rule. */
function aliasCandidates(specifier, rules) {
  const out = [];
  for (const r of rules) {
    if (r.wildcard) {
      if (specifier.startsWith(r.prefix) && specifier.endsWith(r.suffix) && specifier.length >= r.prefix.length + r.suffix.length) {
        const star = specifier.slice(r.prefix.length, specifier.length - r.suffix.length);
        for (const t of r.targets) out.push(t.replaceAll('*', star));
      }
    } else if (specifier === r.prefix) {
      out.push(...r.targets);
    }
  }
  return out;
}

const SOURCE_EXT = new Set(['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.jsx', '.tsx']);
const IMPORT_RE = /(?:from\s*|import\s*\(?\s*|require\s*\(\s*)['"]([^'"]+)['"]/g;
const TEST_RE = /\.(test|spec)\.[cm]?[jt]sx?$/;

const SEVERITY_WEIGHT = { critical: 8, high: 4, medium: 2, low: 1 };
// A claim written by the same agent that wrote the tests carries less
// independent evidence than one from a human-governed spec.
const SOURCE_WEIGHT = { spec: 1, adr: 1, manual: 0.9, annotation: 0.75, comment: 0.75 };

function expandBase(base) {
  const candidates = [base, ...[...SOURCE_EXT].map((e) => base + e), ...[...SOURCE_EXT].map((e) => join(base, 'index' + e))];
  const stripped = base.replace(/\.(js|mjs|cjs)$/, '');
  candidates.push(stripped + '.ts', stripped + '.mts', stripped + '.tsx');
  return candidates;
}

function resolvesTo(fromFile, specifier, targetAbs, aliases) {
  const bases = specifier.startsWith('.') ? [resolve(dirname(fromFile), specifier)] : aliasCandidates(specifier, aliases);
  return bases.some((b) => expandBase(b).includes(targetAbs));
}

/** Does `specifier`, as written in `absFile`, resolve to `targetRel` (relative or alias-resolved)? */
export function specifierResolvesTo(projectDir, absFile, specifier, targetRel) {
  return resolvesTo(absFile, specifier, resolve(projectDir, targetRel), loadAliases(projectDir));
}

/** Clear the alias cache (tests create and delete projects at the same paths). */
export const resetAliasCache = () => aliasCache.clear();

/** Does the file at `absFile` import `targetRel` (relative or alias-resolved)? */
export function fileImports(projectDir, absFile, targetRel) {
  const targetAbs = resolve(projectDir, targetRel);
  const aliases = loadAliases(projectDir);
  let src;
  try {
    src = readFileSync(absFile, 'utf8');
  } catch {
    return false;
  }
  for (const m of src.matchAll(IMPORT_RE)) if (resolvesTo(absFile, m[1], targetAbs, aliases)) return true;
  return false;
}

/**
 * Symbol-aware import relation for discovery and proof callers. Unlike the
 * compatibility boolean above, uncertainty stays explicit and the result
 * carries the barrel witnesses and configuration/source dependencies used.
 */
export function fileImportRelation(projectDir, absFile, targetRel, { limits } = {}) {
  const { rules, configFiles } = loadAliasContext(projectDir);
  return createImportResolver(projectDir, {
    aliases: rules,
    configFiles,
    ...(limits ? { limits } : {}),
  }).relation(absFile, targetRel);
}

/**
 * Number of non-test source files that import `targetRel`: relative specifiers,
 * tsconfig/jsconfig `paths` aliases and package.json `imports` are resolved;
 * bare package specifiers are not. Direct imports only.
 */
export function blastRadius(projectDir, targetRel, inventory) {
  if (targetRel.endsWith('.py')) return pyBlastRadius(projectDir, targetRel);
  const targetAbs = resolve(projectDir, targetRel);
  const aliases = loadAliases(projectDir);
  let count = 0;
  for (const rel of filesOf(projectDir, inventory)) {
    if (!SOURCE_EXT.has(extname(rel)) || TEST_RE.test(rel) || rel === targetRel) continue;
    const abs = join(projectDir, rel);
    let src;
    try {
      src = readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    for (const m of src.matchAll(IMPORT_RE)) {
      if (resolvesTo(abs, m[1], targetAbs, aliases)) {
        count++;
        break;
      }
    }
  }
  return count;
}

// A kill whose defender was written in the same change as the code carries
// less independent evidence. Ranking may read the signal; verdicts never do.
const INDEPENDENCE_WEIGHT = { 'separate-change': 1, unknown: 0.95, 'co-authored': 0.85 };

/** Additive ordering only. Never touches the verdict. */
export function rank({ severity, sourceKind, blast, independence }) {
  const score = SEVERITY_WEIGHT[severity] * (SOURCE_WEIGHT[sourceKind] ?? 0.9) * (1 + Math.log2(1 + blast)) * (INDEPENDENCE_WEIGHT[independence] ?? 1);
  return { score: Number(score.toFixed(3)), blastRadius: blast, tier: severity };
}

/**
 * Where an aliased bare specifier written in `fromFile` resolves:
 * `{ aliased: false }` when no alias rule matches it (a package), else
 * `{ aliased: true, files }` (empty when the alias names nothing readable).
 */
export function resolveAliased(projectDir, fromFile, specifier) {
  // The catch-all an unreadable alias map adds is not a mapping: it says any
  // bare specifier MAY be aliased, which the closure honors; it maps nothing.
  const { rules, configFiles } = loadAliasContext(projectDir);
  const resolved = createImportResolver(projectDir, { aliases: rules.filter((rule) => !rule.opaque), configFiles }).resolveSpecifier(fromFile, specifier);
  if (!resolved.usedAlias) return { aliased: false, files: [] };
  return { aliased: true, files: resolved.status === 'resolved' ? [resolved.file] : resolved.status === 'ambiguous' ? resolved.candidates : [] };
}

/** The import resolver with this project's alias configuration, for callers that walk many files. */
export function projectImportResolver(projectDir, { limits, visible } = {}) {
  const { rules, configFiles } = loadAliasContext(projectDir);
  return createImportResolver(projectDir, { aliases: rules, configFiles, ...(limits ? { limits } : {}), ...(visible ? { visible } : {}) });
}
