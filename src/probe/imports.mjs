import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { sha256 } from '../util/hash.mjs';
import { linkedSourceDirs, packageSpecifier, repositoryRoot, within, workspacePackages } from './workspaces.mjs';

export const IMPORT_LIMITS = Object.freeze({
  maxFileBytes: 1_048_576,
  maxDepth: 32,
  maxModules: 256,
  maxEdges: 1_024,
  maxTotalBytes: 16_777_216,
  maxWitnessPaths: 32,
});

const SOURCE_EXTENSIONS = Object.freeze(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const SCRIPT_FALLBACKS = Object.freeze({ '.js': ['.ts', '.tsx'], '.jsx': ['.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'] });

const identifier = (token, value) => token?.type === 'id' && (value === undefined || token.value === value);
const punct = (token, value) => token?.type === 'punc' && token.value === value;

function decodeString(source, start) {
  const quote = source[start];
  let value = '';
  for (let i = start + 1; i < source.length; i++) {
    const ch = source[i];
    if (ch === quote) return { value, end: i + 1 };
    if (ch === '\n' || ch === '\r') throw new SyntaxError('unterminated string literal');
    if (ch !== '\\') {
      value += ch;
      continue;
    }
    const next = source[++i];
    if (next === undefined) throw new SyntaxError('unterminated string escape');
    const simple = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0', '\\': '\\', "'": "'", '"': '"' };
    if (next in simple) {
      value += simple[next];
      continue;
    }
    if (next === 'x') {
      const hex = source.slice(i + 1, i + 3);
      if (!/^[0-9a-f]{2}$/i.test(hex)) throw new SyntaxError('invalid hexadecimal string escape');
      value += String.fromCodePoint(Number.parseInt(hex, 16));
      i += 2;
      continue;
    }
    if (next === 'u') {
      if (source[i + 1] === '{') {
        const close = source.indexOf('}', i + 2);
        const hex = close === -1 ? '' : source.slice(i + 2, close);
        if (!/^[0-9a-f]{1,6}$/i.test(hex)) throw new SyntaxError('invalid unicode string escape');
        value += String.fromCodePoint(Number.parseInt(hex, 16));
        i = close;
      } else {
        const hex = source.slice(i + 1, i + 5);
        if (!/^[0-9a-f]{4}$/i.test(hex)) throw new SyntaxError('invalid unicode string escape');
        value += String.fromCodePoint(Number.parseInt(hex, 16));
        i += 4;
      }
      continue;
    }
    if (next === '\n') continue;
    if (next === '\r' && source[i + 1] === '\n') {
      i++;
      continue;
    }
    value += next;
  }
  throw new SyntaxError('unterminated string literal');
}

// After these words an expression starts, so a `/` opens a regular expression.
const REGEX_PRECEDING_WORDS = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);

/**
 * Whether a `/` after `prev` starts a regular-expression literal rather than a
 * division. The usual lexer heuristic: after an operand (a name, a number, a
 * string, a closing paren or bracket) it divides; anywhere an expression may
 * start, it is a literal. Without this, a quote inside a regex reads as an
 * unterminated string and the whole module becomes unreadable.
 */
function regexAllowedAfter(tokens) {
  const prev = tokens[tokens.length - 1];
  if (!prev) return true;
  if (prev.type === 'id') return REGEX_PRECEDING_WORDS.has(prev.value);
  if (prev.type !== 'punc') return false;
  if (prev.value === ']') return false;
  if (prev.value === ')') {
    let depth = 1;
    let j = tokens.length - 2;
    while (j >= 0 && depth > 0) {
      if (tokens[j].type === 'punc' && tokens[j].value === ')') depth++;
      else if (tokens[j].type === 'punc' && tokens[j].value === '(') depth--;
      j--;
    }
    return j >= 0 && tokens[j].type === 'id' && /^(?:if|while|for|with)$/.test(tokens[j].value);
  }
  return true;
}

/** End index of the regex literal starting at `start`, or -1 if it is not one. */
function skipRegex(source, start) {
  let inClass = false;
  let i = start + 1;
  for (; i < source.length; i++) {
    const ch = source[i];
    if (ch === '\n' || ch === '\r') return -1;
    if (ch === '\\') { i++; continue; }
    if (inClass) { if (ch === ']') inClass = false; continue; }
    if (ch === '[') inClass = true;
    else if (ch === '/') break;
  }
  if (i >= source.length || i === start + 1) return -1;
  i++;
  while (i < source.length && /[A-Za-z]/.test(source[i])) i++;
  return i;
}

/** End index of the template literal starting at the backtick at `start`, `${…}` expressions included. */
function skipTemplate(source, start) {
  for (let i = start + 1; i < source.length;) {
    const ch = source[i];
    if (ch === '\\') { i += 2; continue; }
    if (ch === '`') return i + 1;
    if (ch === '$' && source[i + 1] === '{') { i = skipTemplateExpression(source, i + 2); continue; }
    i++;
  }
  throw new SyntaxError('unterminated template literal');
}

/** End index just past the `}` closing a template `${` expression that starts at `start`. */
function skipTemplateExpression(source, start) {
  let depth = 0;
  let prev = { type: 'punc', value: '{' };
  for (let i = start; i < source.length;) {
    const ch = source[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === '"' || ch === "'") { i = decodeString(source, i).end; prev = { type: 'string' }; continue; }
    if (ch === '`') { i = skipTemplate(source, i); prev = { type: 'template' }; continue; }
    if (ch === '/' && source[i + 1] === '/') { const end = source.indexOf('\n', i); if (end === -1) break; i = end; continue; }
    if (ch === '/' && source[i + 1] === '*') { const end = source.indexOf('*/', i + 2); if (end === -1) break; i = end + 2; continue; }
    if (ch === '/' && regexAllowedAfter([prev])) {
      const end = skipRegex(source, i);
      if (end !== -1) { i = end; prev = { type: 'regex' }; continue; }
    }
    if (ch === '{') { depth++; prev = { type: 'punc', value: '{' }; i++; continue; }
    if (ch === '}') { if (depth === 0) return i + 1; depth--; prev = { type: 'punc', value: '}' }; i++; continue; }
    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1;
      while (end < source.length && /[\w$]/.test(source[end])) end++;
      prev = { type: 'id', value: source.slice(i, end) };
      i = end;
      continue;
    }
    prev = { type: 'punc', value: ch };
    i++;
  }
  throw new SyntaxError('unterminated template literal');
}

/** A deliberately small lexer: enough grammar to read module boundaries, never executable code. */
export function tokenizeModule(source, { jsx = false } = {}) {
  const tokens = [];
  let lineBreakBefore = false;
  for (let i = 0; i < source.length;) {
    const ch = source[i];
    if (/\s/.test(ch)) {
      if (ch === '\n' || ch === '\r') lineBreakBefore = true;
      i++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      i = source.indexOf('\n', i + 2);
      if (i === -1) break;
      lineBreakBefore = true;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      if (end === -1) throw new SyntaxError('unterminated block comment');
      if (source.slice(i, end + 2).includes('\n')) lineBreakBefore = true;
      i = end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      try {
        const string = decodeString(source, i);
        tokens.push({ type: 'string', value: string.value, index: i, lineBreakBefore });
        lineBreakBefore = false;
        i = string.end;
      } catch (error) {
        // JSX text nodes frequently contain apostrophes ("don't", "it's") outside quotes.
        if (jsx && ch === "'") {
          tokens.push({ type: 'punc', value: ch, index: i, lineBreakBefore });
          lineBreakBefore = false;
          i++;
          continue;
        }
        throw error;
      }
      continue;
    }
    if (ch === '`') {
      const start = i;
      i = skipTemplate(source, i);
      tokens.push({ type: 'template', value: null, index: start, lineBreakBefore });
      lineBreakBefore = false;
      continue;
    }
    if (ch === '/' && regexAllowedAfter(tokens)) {
      const end = skipRegex(source, i);
      if (end !== -1) {
        tokens.push({ type: 'regex', value: null, index: i, lineBreakBefore });
        lineBreakBefore = false;
        i = end;
        continue;
      }
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(source[i + 1] ?? ''))) {
      // A numeric literal is one operand, so a `/` after it is division.
      let end = i + 1;
      while (end < source.length && /[\w.]/.test(source[end])) end++;
      tokens.push({ type: 'num', value: source.slice(i, end), index: i, lineBreakBefore });
      lineBreakBefore = false;
      i = end;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1;
      while (end < source.length && /[\w$]/.test(source[end])) end++;
      tokens.push({ type: 'id', value: source.slice(i, end), index: i, lineBreakBefore });
      lineBreakBefore = false;
      i = end;
      continue;
    }
    tokens.push({ type: 'punc', value: ch, index: i, lineBreakBefore });
    lineBreakBefore = false;
    i++;
  }
  return tokens;
}

function statementEnd(tokens, start) {
  let braces = 0;
  let parens = 0;
  let brackets = 0;
  for (let i = start; i < tokens.length; i++) {
    const t = tokens[i];
    if (i > start && braces === 0 && parens === 0 && brackets === 0 && t.lineBreakBefore && (identifier(t, 'import') || identifier(t, 'export'))) return i;
    if (punct(t, '{')) braces++;
    else if (punct(t, '}')) { if (braces === 0) return i; braces--; }
    else if (punct(t, '(')) parens++;
    else if (punct(t, ')')) parens--;
    else if (punct(t, '[')) brackets++;
    else if (punct(t, ']')) brackets--;
    else if (punct(t, ';') && braces === 0 && parens === 0 && brackets === 0) return i + 1;
  }
  return tokens.length;
}

function namedEntries(tokens, open, close) {
  const entries = [];
  let i = open + 1;
  while (i < close) {
    if (punct(tokens[i], ',')) { i++; continue; }
    let typeOnly = false;
    // `type X` is a type-only specifier; `type` alone, `type as x` and
    // `type,` name a binding called `type`. `type as as x` and `type as,` are
    // the type-only specifier of a binding called `as`.
    if (identifier(tokens[i], 'type') && identifier(tokens[i + 1])) {
      const asName = identifier(tokens[i + 1], 'as');
      if (!asName || identifier(tokens[i + 2], 'as') || !identifier(tokens[i + 2])) { typeOnly = true; i++; }
    }
    if (!identifier(tokens[i])) return null;
    const imported = tokens[i++].value;
    let exported = imported;
    if (identifier(tokens[i], 'as')) {
      i++;
      if (!identifier(tokens[i])) return null;
      exported = tokens[i++].value;
    }
    entries.push({ imported, exported, typeOnly });
    if (i < close && !punct(tokens[i], ',')) return null;
  }
  return entries;
}

function addExplicit(module, name, origin) {
  const existing = module.explicit.get(name) ?? [];
  existing.push(origin);
  module.explicit.set(name, existing);
}

function parseStaticImport(tokens, start, module) {
  const end = statementEnd(tokens, start);
  if (punct(tokens[start + 1], '(')) return start + 1; // dynamic import: parsed below
  if (tokens[start + 1]?.type === 'string') {
    module.requests.push({ specifier: tokens[start + 1].value, mode: 'runtime' });
    module.runtime.push(tokens[start + 1].value);
    return end;
  }
  // `import type { X } from`, `import type X from`, `import type * as X from`
  // are erased. `import type from 'x'` and `import type, { a } from 'x'` are a
  // DEFAULT import named `type`, which loads at runtime (#267).
  const typeIsBinding = identifier(tokens[start + 2], 'from') || punct(tokens[start + 2], ',');
  if (identifier(tokens[start + 1], 'type') && !typeIsBinding) return end;
  const from = tokens.findIndex((t, i) => i > start && i < end && identifier(t, 'from'));
  if (from === -1 || tokens[from + 1]?.type !== 'string') {
    module.uncertain.push('unsupported-syntax');
    return end;
  }
  const specifier = tokens[from + 1].value;
  module.runtime.push(specifier);
  let i = start + 1;
  if (identifier(tokens[i]) && (!identifier(tokens[i], 'type') || typeIsBinding)) {
    module.localImports.set(tokens[i].value, { specifier, imported: 'default' });
    module.requests.push({ specifier, symbol: 'default', local: tokens[i].value, mode: 'symbol' });
    module.bindingTokenIndexes.add(i);
    i++;
    if (punct(tokens[i], ',')) i++;
  }
  if (punct(tokens[i], '*') && identifier(tokens[i + 1], 'as') && identifier(tokens[i + 2])) {
    const local = tokens[i + 2].value;
    module.namespaceImports.push({ specifier, local, tokenIndex: i + 2 });
    module.bindingTokenIndexes.add(i + 2);
  } else if (punct(tokens[i], '{')) {
    const close = tokens.findIndex((t, n) => n > i && n < from && punct(t, '}'));
    const entries = close === -1 ? null : namedEntries(tokens, i, close);
    if (!entries) module.uncertain.push('unsupported-syntax');
    else for (const entry of entries.filter((e) => !e.typeOnly)) {
      module.localImports.set(entry.exported, { specifier, imported: entry.imported });
      module.requests.push({ specifier, symbol: entry.imported, local: entry.exported, mode: 'symbol' });
      const localIndex = tokens.findIndex((t, n) => n > i && n < close && identifier(t, entry.exported));
      if (localIndex !== -1) module.bindingTokenIndexes.add(localIndex);
    }
  }
  return end;
}

/** Index just past the balanced bracket that opens at `open`, or -1. */
function skipBalanced(tokens, open) {
  const pairs = { '(': ')', '[': ']', '{': '}' };
  const stack = [];
  for (let i = open; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type !== 'punc') continue;
    if (pairs[t.value]) stack.push(pairs[t.value]);
    else if (t.value === ')' || t.value === ']' || t.value === '}') {
      if (stack.pop() !== t.value) return -1;
      if (stack.length === 0) return i + 1;
    }
  }
  return -1;
}

/** Past any decorators (`@a`, `@a.b`, `@a(...)`) starting at `i`. */
function skipDecorators(tokens, i) {
  while (punct(tokens[i], '@') && identifier(tokens[i + 1])) {
    i += 2;
    while (punct(tokens[i], '.') && identifier(tokens[i + 1])) i += 2;
    if (punct(tokens[i], '(')) {
      const next = skipBalanced(tokens, i);
      if (next === -1) return i;
      i = next;
    }
  }
  return i;
}

/**
 * The names a binding pattern declares (`a`, `{ a, b: c, ...d }`,
 * `[e, , f = 1]`), or null for a form this reader does not model.
 */
function patternNames(tokens, start, end) {
  if (identifier(tokens[start]) && start + 1 === end) return [tokens[start].value];
  const open = tokens[start];
  if (!punct(open, '{') && !punct(open, '[')) return null;
  const close = skipBalanced(tokens, start);
  if (close !== end) return null;
  const names = [];
  let i = start + 1;
  const last = end - 1;
  while (i < last) {
    if (punct(tokens[i], ',')) { i++; continue; }
    const elementEnd = nextTopLevel(tokens, i, last);
    let at = i;
    if (punct(tokens[at], '.') && punct(tokens[at + 1], '.') && punct(tokens[at + 2], '.')) at += 3;
    else if (punct(open, '{')) {
      if (!identifier(tokens[at]) && tokens[at]?.type !== 'string' && tokens[at]?.type !== 'num') return null;
      if (punct(tokens[at + 1], ':')) at += 2;
      else if (!identifier(tokens[at])) return null;
    }
    // The binding itself ends at a default (`= value`) or at the element's end.
    let bindingEnd = at;
    if (identifier(tokens[at])) bindingEnd = at + 1;
    else if (punct(tokens[at], '{') || punct(tokens[at], '[')) bindingEnd = skipBalanced(tokens, at);
    if (bindingEnd === -1 || bindingEnd > elementEnd) return null;
    if (bindingEnd < elementEnd && !punct(tokens[bindingEnd], '=')) return null;
    const inner = patternNames(tokens, at, bindingEnd);
    if (!inner) return null;
    names.push(...inner);
    i = elementEnd;
  }
  return names;
}

/** Index of the next `,` at bracket depth 0 from `i`, or `end`. */
function nextTopLevel(tokens, i, end) {
  for (let n = i; n < end; n++) {
    const t = tokens[n];
    if (punct(t, '(') || punct(t, '[') || punct(t, '{')) {
      const next = skipBalanced(tokens, n);
      if (next === -1 || next > end) return end;
      n = next - 1;
    } else if (punct(t, ',')) return n;
  }
  return end;
}

/**
 * The names `const a = 1, { b } = o, c: Map<K, V> = m;` declares, or null.
 * A type annotation's generic arguments may hold commas, so `<`/`>` nest
 * while an annotation is open (an `=>` inside it is an arrow, not the
 * initializer).
 */
function declaredNames(tokens, start, end) {
  const names = [];
  let i = start;
  while (i < end) {
    let bindingEnd;
    if (identifier(tokens[i])) bindingEnd = i + 1;
    else if (punct(tokens[i], '{') || punct(tokens[i], '[')) bindingEnd = skipBalanced(tokens, i);
    else return null;
    if (bindingEnd === -1) return null;
    const bound = patternNames(tokens, i, bindingEnd);
    if (!bound) return null;
    names.push(...bound);
    i = bindingEnd;
    if (punct(tokens[i], '!')) i++;
    if (punct(tokens[i], ':')) {
      let angles = 0;
      for (i++; i < end; i++) {
        const t = tokens[i];
        if (punct(t, '<')) angles++;
        else if (punct(t, '>')) angles = Math.max(0, angles - 1);
        else if (punct(t, '=') && punct(tokens[i + 1], '>')) i++;
        else if (punct(t, '(') || punct(t, '[') || punct(t, '{')) { const next = skipBalanced(tokens, i); if (next === -1) return null; i = next - 1; }
        else if (angles === 0 && (punct(t, '=') || punct(t, ',') || punct(t, ';'))) break;
      }
    }
    if (punct(tokens[i], '=')) i = nextTopLevel(tokens, i + 1, end);
    if (punct(tokens[i], ';') || i >= end) break;
    if (!punct(tokens[i], ',')) return null;
    i++;
  }
  return names.length ? names : null;
}

function parseExport(tokens, start, module) {
  const end = statementEnd(tokens, start);
  let i = skipDecorators(tokens, start + 1);
  // Types and ambient declarations export no runtime binding (#267):
  // `export type A = …`, `export type { A } from`, `export interface`,
  // `export declare …`, `export as namespace X`. Nothing to resolve, nothing
  // uncertain.
  if (identifier(tokens[i], 'type') && (identifier(tokens[i + 1]) || punct(tokens[i + 1], '{') || punct(tokens[i + 1], '*'))) return end;
  if (identifier(tokens[i], 'interface') && identifier(tokens[i + 1])) return end;
  if (identifier(tokens[i], 'declare') && identifier(tokens[i + 1])) return end;
  if (identifier(tokens[i], 'as') && identifier(tokens[i + 1], 'namespace')) return end;
  if (punct(tokens[i], '*')) {
    i++;
    let exported = null;
    if (identifier(tokens[i], 'as') && identifier(tokens[i + 1])) { exported = tokens[i + 1].value; i += 2; }
    if (!identifier(tokens[i], 'from') || tokens[i + 1]?.type !== 'string') module.uncertain.push('unsupported-syntax');
    else if (exported) addExplicit(module, exported, { kind: 'namespace', specifier: tokens[i + 1].value });
    else module.stars.push(tokens[i + 1].value);
    if (tokens[i + 1]?.type === 'string') module.runtime.push(tokens[i + 1].value);
    return end;
  }
  if (punct(tokens[i], '{')) {
    const close = tokens.findIndex((t, n) => n > i && n < end && punct(t, '}'));
    const entries = close === -1 ? null : namedEntries(tokens, i, close);
    if (!entries) { module.uncertain.push('unsupported-syntax'); return end; }
    const from = close + 1 < end && identifier(tokens[close + 1], 'from') && tokens[close + 2]?.type === 'string' ? tokens[close + 2].value : null;
    if (from) module.runtime.push(from);
    for (const entry of entries.filter((e) => !e.typeOnly)) {
      addExplicit(module, entry.exported, from
        ? { kind: 'remote', specifier: from, imported: entry.imported }
        : { kind: 'local', local: entry.imported });
    }
    return end;
  }
  if (identifier(tokens[i], 'default')) {
    if (identifier(tokens[i + 1]) && !['function', 'class', 'async', 'abstract', 'interface'].includes(tokens[i + 1].value)
      && (i + 2 >= end || punct(tokens[i + 2], ';'))) {
      addExplicit(module, 'default', { kind: 'local', local: tokens[i + 1].value });
    } else {
      addExplicit(module, 'default', { kind: 'terminal', symbol: 'default' });
    }
    return end;
  }
  if (identifier(tokens[i], 'async') && identifier(tokens[i + 1], 'function')) i++;
  if (identifier(tokens[i], 'abstract') && identifier(tokens[i + 1], 'class')) i++;
  if (identifier(tokens[i], 'const') && identifier(tokens[i + 1], 'enum')) i++;
  const terminal = (name) => { addExplicit(module, name, { kind: 'terminal', symbol: name }); return end; };
  if (identifier(tokens[i], 'function') && punct(tokens[i + 1], '*') && identifier(tokens[i + 2])) return terminal(tokens[i + 2].value);
  // enum and namespace are runtime objects; `module Foo {}` is the old spelling of namespace.
  if (['function', 'class', 'enum', 'namespace', 'module'].some((word) => identifier(tokens[i], word)) && identifier(tokens[i + 1])) return terminal(tokens[i + 1].value);
  if (['const', 'let', 'var'].some((word) => identifier(tokens[i], word))) {
    const names = declaredNames(tokens, i + 1, end);
    if (names) { for (const name of names) terminal(name); return end; }
  }
  module.uncertain.push('unsupported-syntax');
  return end;
}

function requireCall(tokens, i) {
  if (punct(tokens[i - 1], '.')) return null;
  if (!identifier(tokens[i], 'require') || !punct(tokens[i + 1], '(') || tokens[i + 2]?.type !== 'string' || !punct(tokens[i + 3], ')')) return null;
  return { specifier: tokens[i + 2].value, end: i + 4 };
}

function dynamicImportCall(tokens, i) {
  if (!identifier(tokens[i], 'import') || !punct(tokens[i + 1], '(') || tokens[i + 2]?.type !== 'string' || !punct(tokens[i + 3], ')')) return null;
  return { specifier: tokens[i + 2].value, end: i + 4 };
}

/**
 * What one property value of an exported object literal is (#266):
 * - `name` → the local binding (an import, resolved in the post-pass, or a terminal);
 * - `require('x')` → the whole module x; `require('x').y` → x's export y;
 * - `name.member` → resolved in the post-pass (an imported namespace's export,
 *   uncertain for a member of a named import, else a value defined here);
 * - any other expression → a value computed here, a terminal, as `exports.X = call()` is.
 * null when the value hides a module load (`wrap(require('x'))`): its export
 * is that module's, in a way this reader does not model.
 */
function commonJsValue(tokens, s, e, key) {
  if (e - s === 1 && identifier(tokens[s])) return { kind: 'local', local: tokens[s].value };
  const call = requireCall(tokens, s);
  if (call && call.end === e) return { kind: 'namespace', specifier: call.specifier };
  if (call && call.end + 2 === e && punct(tokens[call.end], '.') && identifier(tokens[call.end + 1])) return { kind: 'remote', specifier: call.specifier, imported: tokens[call.end + 1].value };
  if (e - s === 3 && identifier(tokens[s]) && punct(tokens[s + 1], '.') && identifier(tokens[s + 2])) return { kind: 'member', local: tokens[s].value, member: tokens[s + 2].value };
  for (let n = s; n < e; n++) {
    if ((identifier(tokens[n], 'require') || identifier(tokens[n], 'import')) && punct(tokens[n + 1], '(') && !punct(tokens[n - 1], '.')) return null;
  }
  return { kind: 'terminal', symbol: key };
}

/** `{ a, b: c, d: call(), e() {} }` → [{ exported, origin }], or null for a spread, a computed key or an accessor. */
function commonJsObjectEntries(tokens, open) {
  const after = skipBalanced(tokens, open);
  if (after === -1) return null;
  const close = after - 1;
  const entries = [];
  let i = open + 1;
  while (i < close) {
    if (punct(tokens[i], ',')) { i++; continue; }
    if (punct(tokens[i], '.') || punct(tokens[i], '[')) return null; // a spread or a computed key
    const isKey = (t) => identifier(t) || t?.type === 'string' || t?.type === 'num';
    const modifierBeforeKey = (word) => identifier(tokens[i], word) && (isKey(tokens[i + 1]) || punct(tokens[i + 1], '*') || punct(tokens[i + 1], '['));
    if (modifierBeforeKey('get') || modifierBeforeKey('set')) return null; // an accessor
    let method = false;
    if (modifierBeforeKey('async')) { i++; method = true; }
    if (punct(tokens[i], '*')) { i++; method = true; }
    if (!isKey(tokens[i])) return null;
    const key = tokens[i].value;
    i++;
    const valueEnd = nextTopLevel(tokens, i, close);
    let origin;
    if (punct(tokens[i], '(')) origin = { kind: 'terminal', symbol: key }; // a method
    else if (method) return null;
    else if (punct(tokens[i], ':')) origin = commonJsValue(tokens, i + 1, valueEnd, key);
    else if (i === valueEnd && identifier(tokens[i - 1])) origin = { kind: 'local', local: key }; // shorthand
    if (!origin) return null;
    entries.push({ exported: key, origin });
    i = valueEnd;
  }
  return entries;
}

function isCommonJsExportsReference(tokens, i) {
  if (identifier(tokens[i], 'exports')) return i + 1;
  if (identifier(tokens[i], 'module') && punct(tokens[i + 1], '.') && identifier(tokens[i + 2], 'exports')) return i + 3;
  return -1;
}

/**
 * Generated CommonJS uses several export mutations that the deliberately
 * small resolver does not model. Seeing one in a reached module must poison a
 * negative result: otherwise a transpiler helper can hide a real re-export
 * and turn uncertainty into `not-matched`.
 */
function hasUnsupportedCommonJsExportMutation(tokens) {
  for (let i = 0; i < tokens.length; i++) {
    // Object.defineProperty(exports, "name", descriptor) and its
    // module.exports variant can encode getters/re-exports.
    if (identifier(tokens[i], 'Object') && punct(tokens[i + 1], '.')
      && ['defineProperty', 'defineProperties'].some((name) => identifier(tokens[i + 2], name))
      && punct(tokens[i + 3], '(') && isCommonJsExportsReference(tokens, i + 4) !== -1) return true;

    // TypeScript/esbuild-style star forwarding. The helper's implementation
    // is irrelevant; the call mutates the public export surface.
    if (identifier(tokens[i]) && /(?:^|_)exportStar$/.test(tokens[i].value)
      && punct(tokens[i + 1], '(')) {
      let depth = 0;
      for (let n = i + 1; n < tokens.length; n++) {
        if (punct(tokens[n], '(')) depth++;
        else if (punct(tokens[n], ')')) {
          depth--;
          if (depth === 0) break;
        } else if (depth > 0 && isCommonJsExportsReference(tokens, n) !== -1) return true;
      }
    }

    // Computed export writes may be statically spelled today and become
    // dynamic after another compiler transform. Do not partially interpret
    // this family until the grammar is modelled as a whole.
    const afterExports = isCommonJsExportsReference(tokens, i);
    if (afterExports !== -1 && punct(tokens[afterExports], '[')) {
      let depth = 1;
      let n = afterExports + 1;
      while (n < tokens.length && depth > 0) {
        if (punct(tokens[n], '[')) depth++;
        else if (punct(tokens[n], ']')) depth--;
        n++;
      }
      if (depth === 0 && punct(tokens[n], '=')) return true;
    }
  }
  return false;
}

function parseCommonJsExports(tokens, module) {
  if (hasUnsupportedCommonJsExportMutation(tokens)) module.uncertain.push('unsupported-syntax');
  for (let i = 0; i < tokens.length; i++) {
    let exported;
    let eq;
    if (punct(tokens[i - 1], '.')) continue;
    if (identifier(tokens[i], 'module') && punct(tokens[i + 1], '.') && identifier(tokens[i + 2], 'exports')) {
      if (punct(tokens[i + 3], '.')) { exported = tokens[i + 4]?.value; eq = i + 5; }
      else { exported = '*'; eq = i + 3; }
    } else if (identifier(tokens[i], 'exports') && punct(tokens[i + 1], '.')) {
      exported = tokens[i + 2]?.value;
      eq = i + 3;
    }
    if (!exported || !punct(tokens[eq], '=')) continue;
    const call = requireCall(tokens, eq + 1);
    if (call) {
      const imported = punct(tokens[call.end], '.') && identifier(tokens[call.end + 1]) ? tokens[call.end + 1].value : exported;
      module.runtime.push(call.specifier);
      if (exported === '*') module.cjsStars.push(call.specifier);
      else addExplicit(module, exported, { kind: 'remote', specifier: call.specifier, imported });
    } else if (exported === '*' && punct(tokens[eq + 1], '{')) {
      const entries = commonJsObjectEntries(tokens, eq + 1);
      if (!entries) module.uncertain.push('unsupported-syntax');
      else for (const entry of entries) addExplicit(module, entry.exported, entry.origin);
    } else if (exported !== '*' && identifier(tokens[eq + 1]) && punct(tokens[eq + 2], '.') && identifier(tokens[eq + 3])) {
      addExplicit(module, exported, { kind: 'member', local: tokens[eq + 1].value, member: tokens[eq + 3].value });
    } else if (exported !== '*' && identifier(tokens[eq + 1])) {
      addExplicit(module, exported, { kind: 'local', local: tokens[eq + 1].value });
    } else if (exported !== '*') {
      addExplicit(module, exported, { kind: 'terminal', symbol: exported });
    } else {
      module.uncertain.push('unsupported-syntax');
    }
  }
}

function destructuredNames(tokens, open, close) {
  const out = [];
  let i = open + 1;
  while (i < close) {
    if (punct(tokens[i], ',')) { i++; continue; }
    if (!identifier(tokens[i])) return null;
    const imported = tokens[i++].value;
    let local = imported;
    if (punct(tokens[i], ':')) {
      i++;
      if (!identifier(tokens[i])) return null;
      local = tokens[i++].value;
    }
    out.push({ imported, local });
    if (i < close && !punct(tokens[i], ',')) return null;
  }
  return out;
}

function parseRuntimeImports(tokens, module) {
  const consumed = new Set();
  for (let i = 0; i < tokens.length; i++) {
    if (!['const', 'let', 'var'].some((word) => identifier(tokens[i], word))) continue;
    if (punct(tokens[i + 1], '{')) {
      const close = tokens.findIndex((t, n) => n > i + 1 && punct(t, '}'));
      if (close === -1 || !punct(tokens[close + 1], '=')) continue;
      let callStart = close + 2;
      if (identifier(tokens[callStart], 'await')) callStart++;
      const call = requireCall(tokens, callStart) ?? dynamicImportCall(tokens, callStart);
      if (!call) continue;
      const names = destructuredNames(tokens, i + 1, close);
      if (!names) { module.uncertain.push('unsupported-syntax'); continue; }
      module.runtime.push(call.specifier);
      for (const name of names) {
        module.requests.push({ specifier: call.specifier, symbol: name.imported, local: name.local, mode: 'symbol' });
        module.localImports.set(name.local, { specifier: call.specifier, imported: name.imported });
        const localIndex = tokens.findIndex((t, n) => n > i + 1 && n < close && identifier(t, name.local));
        if (localIndex !== -1) module.bindingTokenIndexes.add(localIndex);
      }
      for (let n = callStart; n < call.end; n++) consumed.add(n);
    } else if (identifier(tokens[i + 1]) && punct(tokens[i + 2], '=')) {
      let callStart = i + 3;
      if (identifier(tokens[callStart], 'await')) callStart++;
      const call = requireCall(tokens, callStart) ?? dynamicImportCall(tokens, callStart);
      if (!call) continue;
      module.runtime.push(call.specifier);
      const local = tokens[i + 1].value;
      if (punct(tokens[call.end], '.') && identifier(tokens[call.end + 1])) {
        const imported = tokens[call.end + 1].value;
        module.requests.push({ specifier: call.specifier, symbol: imported, local, mode: 'symbol' });
        module.localImports.set(local, { specifier: call.specifier, imported });
        consumed.add(call.end);
        consumed.add(call.end + 1);
      } else {
        module.namespaceImports.push({ specifier: call.specifier, local, tokenIndex: i + 1 });
      }
      module.bindingTokenIndexes.add(i + 1);
      for (let n = callStart; n < call.end; n++) consumed.add(n);
    }
  }
  for (let i = 0; i < tokens.length; i++) {
    if (consumed.has(i)) continue;
    const call = requireCall(tokens, i) ?? dynamicImportCall(tokens, i);
    if (!call) continue;
    module.runtime.push(call.specifier);
    if (punct(tokens[call.end], '.') && identifier(tokens[call.end + 1])) module.requests.push({ specifier: call.specifier, symbol: tokens[call.end + 1].value, mode: 'symbol' });
    else module.requests.push({ specifier: call.specifier, mode: 'runtime' });
    i = call.end - 1;
  }
}

function namespaceRequests(tokens, module) {
  for (const ns of module.namespaceImports) {
    const names = new Set();
    let opaque = false;
    for (let i = 0; i < tokens.length; i++) {
      if (!identifier(tokens[i], ns.local) || i === ns.tokenIndex || module.bindingTokenIndexes.has(i)) continue;
      if (punct(tokens[i + 1], '.') && identifier(tokens[i + 2])) { names.add(tokens[i + 2].value); continue; }
      if (punct(tokens[i + 1], '[') && tokens[i + 2]?.type === 'string' && punct(tokens[i + 3], ']')) { names.add(tokens[i + 2].value); continue; }
      if (punct(tokens[i - 1], '=') && punct(tokens[i - 2], '}')) {
        let open = i - 2;
        while (open >= 0 && !punct(tokens[open], '{')) open--;
        const entries = open >= 0 ? destructuredNames(tokens, open, i - 2) : null;
        if (entries) { for (const entry of entries) names.add(entry.imported); continue; }
      }
      opaque = true;
    }
    if (opaque || names.size === 0) module.requests.push({ specifier: ns.specifier, mode: 'unknown-namespace', local: ns.local });
    else for (const symbol of names) module.requests.push({ specifier: ns.specifier, symbol, local: ns.local, mode: 'symbol' });
  }
}

/** Parse only the static module forms the resolver promises; unsupported reached forms stay explicit. */
export function parseModuleSource(source, { jsx = false } = {}) {
  const tokens = tokenizeModule(source, { jsx });
  const module = {
    tokens,
    requests: [], runtime: [], explicit: new Map(), stars: [], cjsStars: [],
    localImports: new Map(), namespaceImports: [], bindingTokenIndexes: new Set(), uncertain: [],
  };
  let braces = 0;
  for (let i = 0; i < tokens.length;) {
    if (punct(tokens[i], '{')) { braces++; i++; continue; }
    if (punct(tokens[i], '}')) { braces = Math.max(0, braces - 1); i++; continue; }
    // `import.meta` is an expression, not a static import declaration.
    if (braces === 0 && identifier(tokens[i], 'import') && !punct(tokens[i + 1], '(') && !punct(tokens[i + 1], '.')) { i = parseStaticImport(tokens, i, module); continue; }
    if (braces === 0 && identifier(tokens[i], 'export')) { i = parseExport(tokens, i, module); continue; }
    i++;
  }
  // A CommonJS export form this reader does not model (`module.exports = X`,
  // a computed write, defineProperty, an export-star helper) can hide which
  // binding an importer receives, never which file loads: the closure scans
  // every literal require()/import() call itself, and a computed one is its
  // own issue. So it stays uncertain for binding resolution and does not make
  // the file closure indeterminate (#301 item 8: it selected a claim for a
  // documentation-only change).
  const beforeCommonJsExports = module.uncertain.length;
  parseCommonJsExports(tokens, module);
  const exportSurfaceOnly = module.uncertain.splice(beforeCommonJsExports);
  parseRuntimeImports(tokens, module);
  namespaceRequests(tokens, module);
  for (const [name, origins] of module.explicit) {
    module.explicit.set(name, origins.map((origin) => {
      if (origin.kind === 'member') {
        // `X: ns.y`: an imported namespace's export y; a member of a named
        // import is a property of some other module's value, which this reader
        // does not follow (uncertain, never a terminal it is not).
        const ns = module.namespaceImports.find((entry) => entry.local === origin.local);
        if (ns) return { kind: 'remote', specifier: ns.specifier, imported: origin.member };
        if (module.localImports.has(origin.local)) module.uncertain.push('unsupported-syntax');
        return { kind: 'terminal', symbol: name };
      }
      if (origin.kind !== 'local') return origin;
      const imported = module.localImports.get(origin.local);
      if (imported) return { kind: 'remote', ...imported };
      const ns = module.namespaceImports.find((entry) => entry.local === origin.local);
      if (ns) return { kind: 'remote', specifier: ns.specifier, imported: '*' };
      return { kind: 'terminal', symbol: origin.local };
    }));
  }
  module.runtime = [...new Set(module.runtime)];
  module.stars = [...new Set(module.stars)];
  module.cjsStars = [...new Set(module.cjsStars)];
  module.fileUncertain = [...new Set(module.uncertain)];
  module.uncertain = [...new Set([...module.uncertain, ...exportSurfaceOnly])];
  return module;
}

function inside(root, file) {
  const rel = relative(root, file);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

function candidateFile(path) {
  try {
    return statSync(path).isFile() ? realpathSync(path) : null;
  } catch {
    return null;
  }
}

function expandBase(base) {
  const extension = extname(base);
  const exact = candidateFile(base);
  if (exact) return [exact];
  if (SCRIPT_FALLBACKS[extension]) {
    const stem = base.slice(0, -extension.length);
    return SCRIPT_FALLBACKS[extension].map((ext) => candidateFile(stem + ext)).filter(Boolean);
  }
  // No exact file and no script fallback: the dot may be part of the NAME (`./auth.config` is auth.config.ts), as bundlers and TypeScript read it.
  return [...SOURCE_EXTENSIONS.map((ext) => candidateFile(base + ext)), ...SOURCE_EXTENSIONS.map((ext) => candidateFile(join(base, `index${ext}`)))].filter(Boolean);
}

/** Every string target of a package.json `exports` condition value (`types` excluded: never loaded). */
function conditionTargets(value) {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(conditionTargets);
  if (value && typeof value === 'object') {
    return Object.entries(value).filter(([key]) => key !== 'types' && key !== 'typings').flatMap(([, child]) => conditionTargets(child));
  }
  return [];
}

/**
 * The files a package directory's entry point can be, for `subpath` ('.' or
 * './x'): `exports` (a string, an array, a conditions object or a subpath map
 * with `*` patterns; every condition, since which one loads depends on the
 * caller), else `main`/`module`, else `index`. A condition whose file does not
 * exist cannot be what loads, so it is skipped while another resolves. null
 * when nothing resolves or the manifest cannot be read: a package the closure
 * cannot follow, which the caller must report, never drop.
 */
export function packageEntryFiles(dir, subpath) {
  let pkg;
  try { pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')); } catch { return null; }
  if (!pkg || typeof pkg !== 'object') return null;
  let targets;
  if (pkg.exports !== undefined && pkg.exports !== null) {
    const exp = pkg.exports;
    const keys = exp && typeof exp === 'object' && !Array.isArray(exp) ? Object.keys(exp) : [];
    const dotted = keys.filter((key) => key.startsWith('.'));
    if (dotted.length && dotted.length !== keys.length) return null; // mixed subpaths and conditions: invalid
    const map = dotted.length ? exp : { '.': exp };
    let value = map[subpath];
    let star = null;
    if (value === undefined) {
      const patterns = Object.keys(map).filter((key) => key.includes('*')).map((key) => {
        const [prefix, suffix] = key.split('*');
        return { key, prefix, suffix };
      }).filter(({ prefix, suffix }) => subpath.startsWith(prefix) && subpath.endsWith(suffix) && subpath.length >= prefix.length + suffix.length)
        .sort((a, b) => b.prefix.length - a.prefix.length);
      if (patterns.length) {
        value = map[patterns[0].key];
        star = subpath.slice(patterns[0].prefix.length, subpath.length - patterns[0].suffix.length);
      }
    }
    if (value === undefined) return null;
    targets = conditionTargets(value).map((target) => (star === null ? target : target.split('*').join(star)));
  } else if (subpath === '.') {
    targets = [pkg.main, pkg.module].filter((target) => typeof target === 'string' && target);
    if (!targets.length) targets = ['./index'];
  } else targets = [subpath];
  const files = [...new Set(targets.flatMap((target) => {
    const base = resolve(dir, target);
    return within(dir, base) ? expandBase(base) : [];
  }))];
  return files.length ? files : null;
}

function aliasMatches(specifier, aliases) {
  const matched = aliases.filter((rule) => rule.wildcard
    ? specifier.startsWith(rule.prefix) && specifier.endsWith(rule.suffix ?? '') && specifier.length >= rule.prefix.length + (rule.suffix?.length ?? 0)
    : specifier === rule.prefix);
  const exact = matched.filter((rule) => !rule.wildcard);
  if (exact.length) return exact;
  const score = Math.max(-1, ...matched.map((rule) => rule.prefix.length + (rule.suffix?.length ?? 0)));
  return matched.filter((rule) => rule.prefix.length + (rule.suffix?.length ?? 0) === score);
}

function issue(code, file, specifier) {
  return { code, file, ...(specifier ? { specifier } : {}) };
}

export function createImportResolver(projectDir, { aliases = [], configFiles = [], limits = {}, visible = null } = {}) {
  const root = realpathSync(resolve(projectDir));
  const cap = { ...IMPORT_LIMITS, ...limits };
  const parseCache = new Map();

  const rel = (file) => relative(root, file).split(sep).join('/');
  const display = (file) => inside(root, file) ? rel(file) : file;
  const repo = repositoryRoot(root);
  let workspaceIndex;
  // #272: with `visible` (the files git tracks, see visible-files.mjs), a
  // project file git does not track or ignores does not exist for the
  // resolver: the scratch tree the probe runs in will not contain it either.
  const isVisible = (file) => !visible || !inside(root, file) || visible.has(rel(file));

  /**
   * A bare specifier that names a workspace package (#268): the package's
   * entry files, the manifests that decide them, and whether any of it could
   * not be followed. null when the specifier is an ordinary package: outside
   * the project, and outside the closure.
   */
  function resolveWorkspace(fromFile, specifier) {
    const parsed = packageSpecifier(specifier);
    if (!parsed) return null;
    workspaceIndex ??= workspacePackages(root, repo);
    const dirs = new Set();
    if (workspaceIndex.has(parsed.name)) dirs.add(workspaceIndex.get(parsed.name));
    // Node's own lookup: the nearest node_modules/<name> from the importer up.
    for (let at = dirname(fromFile); within(repo, at); at = dirname(at)) {
      const found = linkedSourceDirs(join(at, 'node_modules', parsed.name), repo);
      if (found) { for (const dir of found) dirs.add(dir); break; }
      if (at === repo || dirname(at) === at) break;
    }
    if (!dirs.size) return null;
    const files = new Set();
    let unreadable = false;
    for (const dir of dirs) {
      const entry = packageEntryFiles(dir, parsed.subpath);
      const shown = entry?.filter(isVisible);
      if (shown?.length) for (const file of shown) files.add(file);
      else unreadable = true;
    }
    return { files: [...files], manifests: [...dirs].map((dir) => join(dir, 'package.json')), unreadable };
  }

  function resolveSpecifier(fromFile, specifier) {
    const aliasRules = aliasMatches(specifier, aliases);
    let bases;
    let usedAlias = false;
    if (specifier.startsWith('.')) bases = [resolve(dirname(fromFile), specifier)];
    else if (aliasRules.length) {
      usedAlias = true;
      bases = [];
      for (const rule of aliasRules) {
        const suffix = rule.suffix ?? '';
        const star = rule.wildcard ? specifier.slice(rule.prefix.length, specifier.length - suffix.length) : '';
        for (const target of rule.targets ?? []) {
          const expanded = expandBase(target.replaceAll('*', star)).filter(isVisible);
          if (expanded.length) { bases.push(...expanded); break; } // ordered TS-path fallback
        }
      }
      const unique = [...new Set(bases)];
      if (unique.length > 1) return { status: 'ambiguous', candidates: unique, usedAlias };
      if (unique.length === 1) return { status: 'resolved', file: unique[0], usedAlias };
      return { status: 'missing', candidates: [], usedAlias };
    } else return { status: 'external', candidates: [], usedAlias: false };
    const candidates = [...new Set(bases.flatMap(expandBase))].filter(isVisible);
    if (candidates.length > 1) return { status: 'ambiguous', candidates, usedAlias };
    if (candidates.length === 1) return { status: 'resolved', file: candidates[0], usedAlias };
    return { status: 'missing', candidates: [], usedAlias };
  }

  function context() {
    return { modules: new Set(), edges: 0, bytes: 0, dependencies: new Set(), issues: [], active: new Set() };
  }

  function addIssue(ctx, code, file, specifier) {
    const value = issue(code, display(file), specifier);
    if (!ctx.issues.some((entry) => JSON.stringify(entry) === JSON.stringify(value))) ctx.issues.push(value);
  }

  function readModule(file, ctx) {
    if (!inside(root, file)) return null;
    if (!ctx.modules.has(file)) {
      if (ctx.modules.size >= cap.maxModules) { addIssue(ctx, 'graph-limit', file); return null; }
      let size;
      try { size = statSync(file).size; } catch { addIssue(ctx, 'unreadable-module', file); return null; }
      if (size > cap.maxFileBytes || ctx.bytes + size > cap.maxTotalBytes) { addIssue(ctx, 'graph-limit', file); return null; }
      ctx.modules.add(file);
      ctx.bytes += size;
    }
    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      addIssue(ctx, 'unreadable-module', file);
      return null;
    }
    const jsx = file.endsWith('.jsx') || file.endsWith('.tsx');
    const cacheKey = `${sha256(text)}:${jsx}`;
    if (parseCache.has(cacheKey)) return parseCache.get(cacheKey);
    try {
      const parsed = parseModuleSource(text, { jsx });
      parseCache.set(cacheKey, parsed);
      return parsed;
    } catch {
      addIssue(ctx, 'unsupported-syntax', file);
      return null;
    }
  }

  function step(ctx, from, specifier) {
    if (++ctx.edges > cap.maxEdges) { addIssue(ctx, 'graph-limit', from, specifier); return { status: 'indeterminate' }; }
    // A bare specifier is resolved only after consulting alias configuration.
    // Record that negative consultation too: adding a previously absent alias
    // to an existing config must invalidate an earlier `not-matched` result.
    if (!specifier.startsWith('.')) for (const file of configFiles) ctx.dependencies.add(resolve(root, file));
    const resolved = resolveSpecifier(from, specifier);
    if (resolved.status === 'ambiguous') {
      addIssue(ctx, 'ambiguous-resolution', from, specifier);
      return { status: 'indeterminate', candidates: resolved.candidates };
    }
    if (resolved.status === 'missing') {
      addIssue(ctx, 'unreadable-module', from, specifier);
      return { status: 'indeterminate' };
    }
    if (resolved.status === 'resolved' && inside(root, resolved.file)) return resolved;
    if (resolved.status !== 'external') return { status: 'external' };
    // A bare specifier naming a workspace package (#274): follow its entry the
    // way the closure does (#268), so discovery sees the binding go into the
    // package. An entry that cannot be resolved or read is indeterminate.
    const pkg = resolveWorkspace(from, specifier);
    if (!pkg) return { status: 'external' };
    for (const manifest of pkg.manifests) ctx.dependencies.add(manifest);
    const entries = pkg.files.filter((file) => inside(root, file));
    // A package outside the project cannot reach a target inside it by name.
    if (!pkg.unreadable && !entries.length) return { status: 'external' };
    if (pkg.unreadable || entries.length !== pkg.files.length) {
      addIssue(ctx, 'unreadable-module', from, specifier);
      return { status: 'indeterminate' };
    }
    if (entries.length > 1) {
      addIssue(ctx, 'ambiguous-resolution', from, specifier);
      return { status: 'indeterminate', candidates: entries };
    }
    return { status: 'resolved', file: entries[0], usedAlias: false };
  }

  function origin(file, symbol, target, ctx, depth, path) {
    if (depth > cap.maxDepth) { addIssue(ctx, 'graph-limit', file); return { origins: new Map(), cycle: false }; }
    if (file === target) return { origins: new Map([[`${file}#${symbol}`, [...path, file]]]), cycle: false };
    const key = `${file}\0${symbol}`;
    if (ctx.active.has(key)) return { origins: new Map(), cycle: true };
    const parsed = readModule(file, ctx);
    if (!parsed) return { origins: new Map(), cycle: false };
    ctx.dependencies.add(file);
    ctx.active.add(key);
    let origins = new Map();
    let cycle = false;
    const explicit = parsed.explicit.get(symbol);
    const candidates = explicit ?? (symbol === 'default' ? [] : [
      ...parsed.stars.map((specifier) => ({ kind: 'remote', specifier, imported: symbol })),
      ...parsed.cjsStars.map((specifier) => ({ kind: 'remote', specifier, imported: symbol })),
    ]);
    for (const candidate of candidates) {
      if (candidate.kind === 'terminal') {
        origins.set(`${file}#${candidate.symbol}`, [...path, file]);
        continue;
      }
      const next = step(ctx, file, candidate.specifier);
      if (next.status === 'indeterminate') continue;
      if (next.status !== 'resolved') continue;
      if (candidate.kind === 'namespace') {
        if (next.file === target) origins.set(`${target}#*`, [...path, file, target]);
        else {
          const reached = runtimeReach(next.file, target, ctx, depth + 1, [...path, file], new Set());
          if (Array.isArray(reached)) origins.set(`${target}#*`, reached);
          else if (reached === false) origins.set(`${next.file}#*`, [...path, file, next.file]);
        }
        continue;
      }
      const found = origin(next.file, candidate.imported, target, ctx, depth + 1, [...path, file]);
      for (const [id, witness] of found.origins) origins.set(id, witness);
      cycle ||= found.cycle;
    }
    if (!explicit?.length && candidates.length === 0 && parsed.uncertain.length) addIssue(ctx, 'unsupported-syntax', file);
    ctx.active.delete(key);
    return { origins, cycle };
  }

  function runtimeReach(file, target, ctx, depth, path, visited) {
    if (depth > cap.maxDepth) { addIssue(ctx, 'graph-limit', file); return null; }
    if (file === target) return [...path, file];
    if (visited.has(file)) return false;
    visited.add(file);
    const parsed = readModule(file, ctx);
    if (!parsed) return null;
    ctx.dependencies.add(file);
    let unknown = parsed.uncertain.length > 0;
    for (const specifier of parsed.runtime) {
      const next = step(ctx, file, specifier);
      if (next.status === 'indeterminate') { unknown = true; continue; }
      if (next.status !== 'resolved') continue;
      const found = runtimeReach(next.file, target, ctx, depth + 1, [...path, file], visited);
      if (Array.isArray(found)) return found;
      if (found === null) unknown = true;
    }
    return unknown ? null : false;
  }

  function evaluateRequest(importer, request, target, ctx) {
    const next = step(ctx, importer, request.specifier);
    if (next.status === 'indeterminate') {
      const outcomes = (next.candidates ?? []).map((file) => {
        if (request.mode === 'unknown-namespace') {
          const reached = runtimeReach(file, target, ctx, 1, [importer], new Set());
          return { status: Array.isArray(reached) ? 'unknown' : reached === null ? 'unknown' : 'other', paths: [] };
        }
        if (file === target) return { status: 'match', paths: [[importer, target]] };
        if (request.mode === 'runtime') {
          const reached = runtimeReach(file, target, ctx, 1, [importer], new Set());
          return { status: Array.isArray(reached) ? 'match' : reached === null ? 'unknown' : 'other', paths: Array.isArray(reached) ? [reached] : [] };
        }
        const result = origin(file, request.symbol, target, ctx, 1, [importer]);
        const witnesses = [...result.origins].filter(([id]) => id.startsWith(`${target}#`)).map(([, witness]) => witness);
        return { status: witnesses.length === 1 && result.origins.size === 1 ? 'match' : result.origins.size > 1 || result.cycle ? 'unknown' : 'other', paths: witnesses };
      });
      return outcomes.length && outcomes.every((value) => value.status === 'match')
        ? { status: 'matched', paths: outcomes.flatMap((value) => value.paths) }
        : { status: 'indeterminate', paths: [] };
    }
    if (next.status !== 'resolved') return { status: 'not-matched', paths: [] };
    if (request.mode === 'unknown-namespace') {
      const reached = runtimeReach(next.file, target, ctx, 1, [importer], new Set());
      return Array.isArray(reached) || reached === null ? { status: 'indeterminate', paths: [] } : { status: 'not-matched', paths: [] };
    }
    if (next.file === target) return { status: 'matched', paths: [[importer, target]] };
    if (request.mode === 'runtime') {
      const reached = runtimeReach(next.file, target, ctx, 1, [importer], new Set());
      return Array.isArray(reached) ? { status: 'matched', paths: [reached] } : { status: reached === null ? 'indeterminate' : 'not-matched', paths: [] };
    }
    const found = origin(next.file, request.symbol, target, ctx, 1, [importer]);
    if (found.origins.size > 1) {
      addIssue(ctx, 'ambiguous-resolution', next.file, request.symbol);
      return { status: 'indeterminate', paths: [] };
    }
    if (found.origins.size === 1) {
      const [id, witness] = [...found.origins][0];
      return id.startsWith(`${target}#`) ? { status: 'matched', paths: [witness] } : { status: 'not-matched', paths: [] };
    }
    if (found.cycle) {
      addIssue(ctx, 'cyclic-export-without-origin', next.file, request.symbol);
      return { status: 'indeterminate', paths: [] };
    }
    return ctx.issues.length ? { status: 'indeterminate', paths: [] } : { status: 'not-matched', paths: [] };
  }

  function relation(absImporter, targetRel) {
    let importer;
    try { importer = realpathSync(resolve(absImporter)); }
    catch { return { status: 'indeterminate', bindings: [], paths: [], dependencies: [], reason: 'unreadable-module', issues: [issue('unreadable-module', display(resolve(absImporter)))] }; }
    const targetPath = resolve(root, targetRel);
    if (!existsSync(targetPath)) return { status: 'indeterminate', bindings: [], paths: [], dependencies: [], reason: 'unreadable-module', issues: [issue('unreadable-module', targetRel)] };
    const target = realpathSync(targetPath);
    const ctx = context();
    const parsed = readModule(importer, ctx);
    if (!parsed) return finish('indeterminate', [], [], ctx);
    if (parsed.uncertain.length) addIssue(ctx, 'unsupported-syntax', importer);
    const paths = [];
    const bindings = new Set();
    let indeterminate = parsed.uncertain.length > 0;
    for (const request of parsed.requests) {
      const result = evaluateRequest(importer, request, target, ctx);
      if (result.status === 'matched') {
        paths.push(...result.paths);
        if (request.local) bindings.add(request.local);
      } else if (result.status === 'indeterminate') indeterminate = true;
    }
    if (paths.length && !parsed.uncertain.length) return finish('matched', [...bindings], paths, ctx);
    return finish(indeterminate ? 'indeterminate' : 'not-matched', [], [], ctx);
  }

  function finish(status, bindings, paths, ctx) {
    const normalizedPaths = [];
    const seen = new Set();
    for (const path of paths) {
      const normalized = path.map(display);
      const key = normalized.join('\0');
      if (!seen.has(key) && normalizedPaths.length < cap.maxWitnessPaths) { seen.add(key); normalizedPaths.push(normalized); }
    }
    const dependencies = [...ctx.dependencies]
      .filter((file) => inside(root, file))
      .map(rel)
      .sort();
    const issues = [...ctx.issues].sort((a, b) => `${a.file}\0${a.code}\0${a.specifier ?? ''}`.localeCompare(`${b.file}\0${b.code}\0${b.specifier ?? ''}`));
    return {
      status,
      bindings: [...new Set(bindings)].sort(),
      paths: normalizedPaths.sort((a, b) => a.join('\0').localeCompare(b.join('\0'))),
      dependencies,
      ...(status === 'indeterminate' ? { reason: issues[0]?.code ?? 'unsupported-syntax' } : {}),
      ...(issues.length ? { issues } : {}),
    };
  }

  /**
   * Every project file the given modules load, transitively — the input set a
   * verdict about them depends on. Unlike `relation`, nothing here is directed
   * at a target: each specifier a module names is followed, because a change
   * anywhere in what a defender or its subject loads can change the answer.
   *
   * Over-inclusion is the safe side (a needless re-probe costs a run); under-
   * inclusion is a reused verdict nobody measured. So an ambiguous resolution
   * includes every candidate, and anything that cannot be followed — a
   * computed `import(x)`/`require(x)`, a project-relative or aliased specifier
   * that resolves to nothing, a module the lexer cannot read, or a graph over
   * `IMPORT_LIMITS` — makes the closure `indeterminate` instead of silently
   * smaller. Bare specifiers that match no alias are packages: outside the
   * project, and outside this closure.
   */
  function closure(absFiles) {
    const ctx = context();
    const files = new Set();
    let frontier = [];
    for (const abs of absFiles) {
      let real;
      try { real = realpathSync(resolve(abs)); } catch { addIssue(ctx, 'unreadable-module', resolve(abs)); continue; }
      if (inside(root, real) && !files.has(real)) { files.add(real); frontier.push(real); }
    }
    for (let depth = 0; frontier.length; depth++) {
      if (depth > cap.maxDepth) { addIssue(ctx, 'graph-limit', frontier[0]); break; }
      const next = [];
      for (const file of frontier) {
        if (!SOURCE_EXTENSIONS.includes(extname(file))) {
          // Data a module imports (JSON, CSS): an input, but it imports nothing.
          if (!ctx.modules.has(file)) {
            if (ctx.modules.size >= cap.maxModules) { addIssue(ctx, 'graph-limit', file); continue; }
            let size;
            try { size = statSync(file).size; } catch { addIssue(ctx, 'unreadable-module', file); continue; }
            if (size > cap.maxFileBytes || ctx.bytes + size > cap.maxTotalBytes) { addIssue(ctx, 'graph-limit', file); continue; }
            ctx.modules.add(file);
            ctx.bytes += size;
          }
          continue;
        }
        const parsed = readModule(file, ctx);
        if (!parsed) continue;
        if ((parsed.fileUncertain ?? parsed.uncertain).length) addIssue(ctx, 'unsupported-syntax', file);
        const { specifiers, optional, computed } = closureSpecifiers(parsed);
        if (computed) addIssue(ctx, 'computed-specifier', file);
        for (const specifier of specifiers) {
          if (++ctx.edges > cap.maxEdges) { addIssue(ctx, 'graph-limit', file, specifier); break; }
          if (!specifier.startsWith('.')) for (const config of configFiles) ctx.dependencies.add(resolve(root, config));
          const found = resolveSpecifier(file, specifier);
          if (found.status === 'missing') {
            // A mock factory may name a module that does not exist (a virtual
            // mock); nothing loads, so nothing is missing from the closure.
            if (!optional.has(specifier)) addIssue(ctx, 'unreadable-module', file, specifier);
            continue;
          }
          let targets = found.status === 'resolved' ? [found.file] : found.status === 'ambiguous' ? found.candidates : [];
          if (found.status === 'external') {
            // A workspace package is source the defenders run, reached by a
            // name instead of a path. Followed like a relative import when it
            // is inside the project; inside the repository but outside the
            // project it cannot be hashed project-relative, so the closure is
            // indeterminate — never silently smaller (#268).
            const pkg = resolveWorkspace(file, specifier);
            if (pkg) {
              for (const manifest of pkg.manifests) ctx.dependencies.add(manifest);
              if (pkg.unreadable || [...pkg.files, ...pkg.manifests].some((path) => !inside(root, path))) addIssue(ctx, 'unreadable-module', file, specifier);
              targets = pkg.files;
            }
          }
          for (const target of targets) {
            // A resolved file outside the project (a relative import out of
            // it) is source the defenders run that cannot be hashed
            // project-relative: indeterminate, never silently smaller (#273).
            // A workspace package already recorded its issue above.
            if (!inside(root, target)) { if (found.status !== 'external') addIssue(ctx, 'unreadable-module', file, specifier); continue; }
            if (files.has(target)) continue;
            files.add(target);
            next.push(target);
            // Jest/Vitest substitute an adjacent `__mocks__` file for a mocked
            // module without a factory. It is loaded instead, so it is an input.
            const manual = join(dirname(target), '__mocks__', basename(target));
            if (optional.has(specifier) && existsSync(manual)) {
              const real = realpathSync(manual);
              if (!files.has(real)) { files.add(real); next.push(real); }
            }
          }
        }
      }
      frontier = next;
    }
    for (const file of ctx.dependencies) if (inside(root, file) && existsSync(file)) files.add(file);
    const issues = [...ctx.issues].sort((a, b) => `${a.file}\0${a.code}\0${a.specifier ?? ''}`.localeCompare(`${b.file}\0${b.code}\0${b.specifier ?? ''}`));
    return {
      status: issues.length ? 'indeterminate' : 'complete',
      files: [...files].filter((file) => inside(root, file)).map(rel).sort(),
      ...(issues.length ? { issues } : {}),
    };
  }

  return { relation, resolveSpecifier, closure };
}

// Test-framework calls whose first argument names a module that may be loaded
// in place of, or alongside, an import (`vi.mock`, `jest.requireActual`, ...).
const MODULE_NAMING_CALLS = new Set(['mock', 'doMock', 'unmock', 'importActual', 'importMock', 'requireActual', 'requireMock']);

/**
 * The specifiers a parsed module may load, for `closure`. Reads the parser's
 * own lists and scans the tokens once more for what the parser ignores: a
 * dynamic `import()` or `require()` whose argument is not a single string
 * literal (`computed`), an `import('x', { with })` form, and the module names
 * test frameworks take (`optional`: they may name a virtual module).
 */
function closureSpecifiers(parsed) {
  const specifiers = new Set([...parsed.runtime, ...parsed.stars, ...parsed.cjsStars, ...parsed.requests.map((request) => request.specifier)]);
  for (const origins of parsed.explicit.values()) for (const origin of origins) if (origin.kind === 'remote') specifiers.add(origin.specifier);
  const optional = new Set();
  let computed = false;
  const { tokens } = parsed;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type !== 'id' || !punct(tokens[i + 1], '(')) continue;
    const member = punct(tokens[i - 1], '.');
    const arg = tokens[i + 2];
    const literal = arg?.type === 'string' && (punct(tokens[i + 3], ')') || punct(tokens[i + 3], ','));
    if ((token.value === 'import' && !member) || (token.value === 'require' && !member && !identifier(tokens[i - 1], 'function'))) {
      if (literal) specifiers.add(arg.value);
      else computed = true;
    } else if (member && MODULE_NAMING_CALLS.has(token.value) && literal) {
      specifiers.add(arg.value);
      if (!parsed.runtime.includes(arg.value)) optional.add(arg.value);
    }
  }
  return { specifiers: [...specifiers].sort(), optional, computed };
}

/** Convenience for callers that do not need to share the resolver's parse cache. */
export function fileImportRelation(projectDir, absImporter, targetRel, options) {
  return createImportResolver(projectDir, options).relation(absImporter, targetRel);
}
