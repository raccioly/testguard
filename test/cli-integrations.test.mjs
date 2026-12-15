import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMMAND_OPTIONS, POSITIONAL_LIMITS } from '../src/cli.mjs';
import { prePushBlock, githubWorkflow, gitlabCi } from '../src/init/managed.mjs';
import { FAST_LOOP } from '../src/mcp/tools.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const COMMANDS = new Set(Object.keys(COMMAND_OPTIONS));

// Options in parseArgs that take a string value (when given as `--opt val`).
const VALUE_OPTIONS = new Set([
  'claims', 'confirm', 'budget', 'command-budget', 'out', 'evidence', 'baseline',
  'severity', 'max', 'ref', 'workers', 'fault-workers', 'claim', 'require-origin',
  'fault', 'changed', 'when-no-base', 'since', 'exclude', 'ignore', 'ci-evidence',
  'ci', 'runner-cmd', 'report-format', 'test-glob', 'python', 'runner',
  'node-modules', 'scratch-dir', 'progress',
]);

/**
 * Tokenize a shell-like invocation string, stripping comments, redirections,
 * and trailing prose punctuation so extracted doc/template commands parse cleanly.
 */
function tokenize(line) {
  const tokens = [];
  let i = 0;
  while (i < line.length) {
    while (i < line.length && /\s/.test(line[i])) i++;
    if (i >= line.length) break;
    if (line[i] === '#') break;
    if (line[i] === '>' || line[i] === '|') break;
    let tok = '';
    while (i < line.length && !/\s/.test(line[i])) {
      const ch = line[i];
      if (ch === '"' || ch === "'") {
        const quote = ch;
        i++;
        while (i < line.length && line[i] !== quote) {
          tok += line[i++];
        }
        if (i < line.length && line[i] === quote) i++;
      } else {
        if (ch === '>' || ch === '|') break;
        tok += ch;
        i++;
      }
    }
    if (tok) tokens.push(tok);
  }
  return tokens;
}

/**
 * Parse a `testguard ...` token list after the binary prefix and validate
 * the command name, every `--option` against COMMAND_OPTIONS[cmd], and
 * positional count against POSITIONAL_LIMITS[cmd].
 */
function assertValidInvocation(args, sourceLabel) {
  const cleaned = args.map((t) => t.replace(/[\\.,;:)`]+$/, '')).filter(Boolean);
  expect(cleaned.length, `${sourceLabel}: missing subcommand`).toBeGreaterThan(0);

  // Leading --version / --help before subcommand is valid top-level usage.
  if (cleaned[0] === '--version' || cleaned[0] === '--help' || cleaned[0] === '-v' || cleaned[0] === '-h') return;

  const cmd = cleaned[0];
  expect(COMMANDS.has(cmd), `${sourceLabel}: unknown command "${cmd}" in [${cleaned.join(' ')}]`).toBe(true);
  const allowed = COMMAND_OPTIONS[cmd];
  const positionals = [];
  for (let i = 1; i < cleaned.length; i++) {
    const tok = cleaned[i];
    if (tok === '--') {
      positionals.push(...cleaned.slice(i + 1));
      break;
    }
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      const name = eq === -1 ? tok.slice(2) : tok.slice(2, eq);
      expect(allowed, `${sourceLabel}: "${cmd}" should accept "--${name}" (${cleaned.join(' ')})`).toContain(name);
      if (eq === -1 && VALUE_OPTIONS.has(name) && i + 1 < cleaned.length && !cleaned[i + 1].startsWith('--')) {
        i++;
      }
    } else if (tok.startsWith('-') && tok.length === 2) {
      const shortMap = { h: 'help', v: 'version' };
      const mapped = shortMap[tok[1]];
      expect(mapped, `${sourceLabel}: unknown short option "${tok}"`).toBeTruthy();
      expect(allowed, `${sourceLabel}: "${cmd}" should accept "--${mapped}"`).toContain(mapped);
    } else if (!tok.startsWith('$') && !tok.startsWith('[')) {
      positionals.push(tok);
    }
  }
  expect(
    positionals.length,
    `${sourceLabel}: "${cmd}" allows <= ${POSITIONAL_LIMITS[cmd]} positional(s), got ${JSON.stringify(positionals)}`,
  ).toBeLessThanOrEqual(POSITIONAL_LIMITS[cmd]);
}

/**
 * Extract literal `testguard <subcommand> ...` invocations from prose, markdown
 * backticks, or shell templates. Skips prose phrases (e.g. `testguard claims file`).
 */
function extractInvocations(text) {
  const results = [];
  const binaryRe = /(?:^|[\s`"'(])(?:npx\s+(?:(?:-y|--no-install)\s+)?testguard-cli(?:@[^\s`"')]+)?|(?:\S*\/)?testguard(?:-cli)?)\s+([a-z]+(?:\s+[^`\n"|;&)]*)?)/gm;
  let m;
  while ((m = binaryRe.exec(text)) !== null) {
    const rest = m[1];
    const toks = tokenize(rest);
    if (!toks.length) continue;
    const cmd = toks[0].replace(/[.,;:)`]+$/, '');
    if (!COMMANDS.has(cmd)) continue;
    // Skip English prose like "testguard gate separately" or "testguard probe inputs"
    const restAfterCmd = toks.slice(1).filter((t) => !t.startsWith('<'));
    if (restAfterCmd.length > 0 && !restAfterCmd[0].startsWith('-') && !['.', '[dir]', '<file>', '<test>', '<test-file>', '${arg}', '$dir', '$DIR'].some((p) => restAfterCmd[0].includes(p.replace(/[{}]/g, '')) || restAfterCmd[0] === p)) {
      const cut = toks.findIndex((t, idx) => idx > 0 && !t.startsWith('-') && !t.startsWith('<') && !t.startsWith('[') && t !== '.');
      if (cut === 1) continue;
      results.push(cut === -1 ? toks : toks.slice(0, cut));
      continue;
    }
    // Also stop if English prose follows a boolean flag (e.g. `testguard init --upgrade rewrites it`)
    const out = [toks[0]];
    for (let i = 1; i < toks.length; i++) {
      const t = toks[i];
      if (t.startsWith('-')) {
        out.push(t);
        const optName = t.startsWith('--') ? t.slice(2).split('=')[0] : '';
        if (VALUE_OPTIONS.has(optName) && !t.includes('=') && i + 1 < toks.length) out.push(toks[++i]);
      } else if (['.', '[dir]', '<file>', '<test>', '<test-file>', '$dir', '$DIR'].includes(t) || t.startsWith('<')) {
        out.push(t);
      } else {
        break;
      }
    }
    results.push(out);
  }
  return results;
}

describe('every shipped integration and guide builds valid TestGuard CLI invocations', () => {
  it('action.yml builds valid invocations for every documented and supported command (including --claims scoping)', () => {
    const yml = readFileSync(join(ROOT, 'action.yml'), 'utf8');
    // Extract the claims guard case statement and verify only --claims commands pass --claims.
    const caseMatch = /case "\$TG_COMMAND" in\s*\n\s*([^)]+)\)/.exec(yml);
    expect(caseMatch, 'action.yml must guard --claims by TG_COMMAND').toBeTruthy();
    const claimsCmds = caseMatch[1].split('|').map((s) => s.trim());
    for (const cmd of claimsCmds) {
      expect(COMMAND_OPTIONS[cmd], `action.yml passes --claims to ${cmd}`).toContain('claims');
    }

    // Build concrete ARGS for every command action.yml documents and verify against COMMAND_OPTIONS.
    const commandsInInput = yml.match(/Command to run:\s*([^\n']+)/)?.[1]
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean) ?? [];
    expect(commandsInInput.length).toBeGreaterThanOrEqual(5);

    for (const cmd of [...new Set([...commandsInInput, 'status', 'scaffold', 'admit', 'init', 'clean', 'mcp'])]) {
      const argv = [cmd, '.'];
      if (claimsCmds.includes(cmd)) argv.push('--claims', 'testguard.claims.json');
      if (cmd === 'probe') argv.push('--severity', 'low', '--confirm', '3', '--budget', '120000', '--no-escalate', '--allow-empty', '--runner', 'vitest', '--python', 'python3', '--changed', 'origin/main');
      if (cmd === 'brief') argv.push('--text');
      if (cmd === 'gate') argv.push('--changed', 'origin/main', '--strict');
      if (cmd === 'mcp') argv.pop(); // action.yml shouldn't add positional `.`, check mcp directly
      assertValidInvocation(argv, `action.yml simulation (${cmd})`);
    }
  });

  it('packaging/gitlab/testguard.gitlab-ci.yml builds valid gate, probe, and brief invocations', () => {
    const gitlab = readFileSync(join(ROOT, 'packaging', 'gitlab', 'testguard.gitlab-ci.yml'), 'utf8');
    expect(gitlab).toContain('gate . $ARGS');
    expect(gitlab).toContain('probe . --quiet');
    expect(gitlab).toContain('brief .');
    expect(gitlab).toContain('brief . --markdown');

    const invocations = [
      ['gate', '.', '--strict'],
      ['probe', '.', '--quiet', '--severity', 'low', '--confirm', '3', '--budget', '120000', '--no-escalate', '--runner', 'vitest', '--python', 'python3', '--changed', 'auto'],
      ['brief', '.'],
      ['brief', '.', '--markdown'],
    ];
    for (const argv of invocations) {
      assertValidInvocation(argv, 'packaging/gitlab/testguard.gitlab-ci.yml');
    }
  });

  it('.pre-commit-hooks.yaml hook entry lines use only valid commands and options', () => {
    const hooks = readFileSync(join(ROOT, '.pre-commit-hooks.yaml'), 'utf8');
    const entries = [...hooks.matchAll(/^\s*entry:\s*(.+)$/gm)].map((m) => m[1].trim());
    expect(entries.length).toBeGreaterThanOrEqual(3);
    for (const entry of entries) {
      const tokens = tokenize(entry);
      expect(tokens[0]).toBe('testguard');
      assertValidInvocation(tokens.slice(1), `.pre-commit-hooks.yaml (${entry})`);
    }
  });

  it('src/init templates and generators build valid hook, CI, SKILL, and session-hook commands', () => {
    const install = { node: true, python: false, run: 'npm ci' };
    const rendered = [
      ['prePushBlock(.)', prePushBlock('.', { version: '0.26.7' })],
      ['githubWorkflow(.)', githubWorkflow({ dir: '.', install, version: '0.26.7' })],
      ['gitlabCi(.)', gitlabCi({ dir: '.', install, version: '0.26.7' })],
    ];
    for (const [label, body] of rendered) {
      // Explicit runtime invocations from rendered templates (skipping echo/diagnostic strings):
      const lines = body.split('\n').filter((l) => /(?:"\$@"|\$TESTGUARD)\s+(?:probe|brief)\b/.test(l) && !l.trim().startsWith('#'));
      expect(lines.length, label).toBeGreaterThan(0);
      for (const line of lines) {
        const m = /(?:"\$@"|\$TESTGUARD)\s+((?:probe|brief)\b[^|;&]*)/.exec(line);
        expect(m, line).toBeTruthy();
        assertValidInvocation(tokenize(m[1]), label);
      }
    }

    const initDir = join(ROOT, 'src', 'init');
    const initSources = [
      join(initDir, 'init.mjs'),
      join(initDir, 'activation.mjs'),
      join(initDir, 'managed.mjs'),
      join(initDir, 'templates', 'SKILL.md'),
    ];
    for (const file of initSources) {
      if (!existsSync(file)) continue;
      const raw = readFileSync(file, 'utf8').replace(/\$\{arg\}/g, ' .');
      const extracted = extractInvocations(raw);
      expect(extracted.length, `${file} should yield at least one invocation`).toBeGreaterThan(0);
      for (const argv of extracted) {
        assertValidInvocation(argv, file);
      }
    }
  });

  it('docs/guides/ci/* examples use only valid commands and options', () => {
    const ciDir = join(ROOT, 'docs', 'guides', 'ci');
    const guides = readdirSync(ciDir).filter((f) => f.endsWith('.md'));
    expect(guides.sort()).toEqual(['github-actions.md', 'gitlab.md', 'pre-commit.md']);
    for (const guide of guides) {
      const path = join(ciDir, guide);
      const extracted = extractInvocations(readFileSync(path, 'utf8'));
      expect(extracted.length, `${guide} should have extracted CLI invocations`).toBeGreaterThan(0);
      for (const argv of extracted) {
        assertValidInvocation(argv, `docs/guides/ci/${guide}`);
      }
    }
  });

  it('src/mcp/tools.mjs FAST_LOOP commands are valid CLI invocations', () => {
    const entries = Object.entries(FAST_LOOP).filter(([, cmdLine]) => typeof cmdLine === 'string' && cmdLine.startsWith('testguard '));
    expect(entries.length).toBeGreaterThanOrEqual(4);
    for (const [name, cmdLine] of entries) {
      const tokens = tokenize(cmdLine);
      assertValidInvocation(tokens.slice(1), `src/mcp/tools.mjs FAST_LOOP.${name}`);
    }
  });
});
