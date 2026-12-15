// The CLI surface — help text, the JSON documents commands print, and the
// config files they read — is a second copy of facts the code owns. Each test
// here derives the fact from the code and asks the surface to carry it, so the
// two cannot drift apart the way they did: `gate --explain` omitting `.py`,
// `baseline --json` printing a document its own schema refuses, or cross-command
// options silently ignored.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { main, commandUsage, USAGE, COMMAND_OPTIONS, POSITIONAL_LIMITS } from '../src/cli.mjs';
import { SOURCE_EXT, explainExclusions, DEFAULT_EXCLUDES } from '../src/gate/changed.mjs';
import { RUNNER_NAMES } from '../src/probe/runners/index.mjs';
import { validate } from '../spec/lib/validate.mjs';
import { FIXTURE_GIT } from './helpers/git.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const capture = () => { const lines = { out: [], err: [] }; return { lines, io: { out: (s) => lines.out.push(s), err: (s) => lines.err.push(s) } }; };
const EVIDENCE = new URL('../spec/conformance/examples/evidence.json', import.meta.url);

const dirs = [];
const gitDir = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tg-surface-')));
  dirs.push(dir);
  const g = (...args) => spawnSync('git', [...FIXTURE_GIT, '-c', 'user.email=s@example.invalid', '-c', 'user.name=s', ...args], { cwd: dir, encoding: 'utf8' });
  g('init', '-q');
  g('commit', '-q', '--allow-empty', '-m', 'init');
  return dir;
};
afterEach(() => { while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true }); });

describe('baseline --json prints a status document that conforms', () => {
  it('freezing: the status document plus baseline {path, frozen} validates', async () => {
    const dir = gitDir();
    writeFileSync(join(dir, 'ev.json'), readFileSync(EVIDENCE));
    const c = capture();
    expect(await main(['baseline', dir, '--evidence', join(dir, 'ev.json'), '--out', join(dir, 'b.json'), '--json'], c.io)).toBe(0);
    const doc = JSON.parse(c.lines.out.join('\n'));
    expect(doc.baseline).toEqual({ path: join(dir, 'b.json'), frozen: expect.any(Number) });
    expect(validate('status', doc).errors).toEqual([]);
  });

  it('re-stamping: the status document plus baseline {path, restamped} validates', async () => {
    const dir = gitDir();
    const evidence = JSON.parse(readFileSync(EVIDENCE, 'utf8'));
    writeFileSync(join(dir, 'ev.json'), JSON.stringify(evidence));
    expect(await main(['baseline', dir, '--evidence', join(dir, 'ev.json'), '--out', join(dir, 'b.json')], capture().io)).toBe(0);
    evidence.run.repo = { head: 'c'.repeat(40), dirty: false };
    writeFileSync(join(dir, 'ev.json'), JSON.stringify(evidence));
    const c = capture();
    expect(await main(['baseline', dir, '--evidence', join(dir, 'ev.json'), '--out', join(dir, 'b.json'), '--restamp', '--json'], c.io)).toBe(0);
    const doc = JSON.parse(c.lines.out.join('\n'));
    expect(doc.baseline).toEqual({ path: join(dir, 'b.json'), restamped: 'c'.repeat(40) });
    expect(validate('status', doc).errors).toEqual([]);
  });
});

describe('gate --explain is derived from the extension list the gate uses', () => {
  it('names every source extension, .py included, and every default exclusion', () => {
    const text = explainExclusions().join('\n');
    for (const ext of SOURCE_EXT) expect(text).toContain(ext);
    expect(text).toContain('.py');
    for (const g of DEFAULT_EXCLUDES) expect(text).toContain(g);
  });

  it('is what the command prints', async () => {
    const c = capture();
    expect(await main(['gate', '--explain'], c.io)).toBe(0);
    expect(c.lines.out).toEqual(explainExclusions());
  });
});

describe('the help says only what each command accepts', () => {
  it('does not promise --json to mcp, which refuses it', async () => {
    expect(USAGE).not.toMatch(/every command accepts --json/);
    expect(commandUsage('mcp')).not.toMatch(/--json/);
    const c = capture();
    expect(await main(['mcp', '--json'], c.io)).toBe(3);
  });

  it('admit help names every runner option it accepts, and --python', () => {
    const help = commandUsage('admit');
    for (const flag of ['--runner <name>', '--runner-cmd', '--test-glob <glob>', '--node-modules', '--python <path>']) expect(help).toContain(flag);
    expect(help).toMatch(/--python <path>.*TESTGUARD_PYTHON.*bare name is looked up on PATH/s);
  });

  it('probe help names --test-glob as repeatable and tied to --runner-cmd', () => {
    expect(commandUsage('probe')).toMatch(/--test-glob <glob>\s+\(repeatable; needs --runner-cmd\)/);
  });

  it('probe --python states the real resolution order, and --serial does not claim the always-on xdist flag', () => {
    const probe = commandUsage('probe');
    expect(probe).toMatch(/\$VIRTUAL_ENV, then the project's\s+\.venv, venv, \.env, then python3, then python on PATH/);
    expect(probe).not.toMatch(/--serial[^\n]*\n[^\n]*pytest -p no:xdist/);
    expect(probe).toMatch(/--serial[\s\S]*even when --workers is higher/);
  });

  it('the runner list keeps the one-line format the docs test reads', () => {
    expect(/--runner <name>\s+([^\n]+)/.exec(USAGE)[1].split('|').map((s) => s.trim())).toContain('auto');
  });
});

describe('per-command option compatibility and positional validation', () => {
  it('warns on stderr and continues for cross-command options that have no effect', async () => {
    const dir = gitDir();
    writeFileSync(join(dir, 'testguard.claims.json'), JSON.stringify({ schemaVersion: 1, claims: [] }));
    writeFileSync(join(dir, 'a.mjs'), 'export const x = 1;\n');
    for (const [argv, opt, cmd] of [
      [['status', dir, '--confirm', '1'], 'confirm', 'status'],
      [['clean', dir, '--changed', 'HEAD'], 'changed', 'clean'],
      [['gate', dir, '--changed', 'HEAD', '--runner', 'vitest'], 'runner', 'gate'],
      [['baseline', dir, '--workers', '2'], 'workers', 'baseline'],
      [['scaffold', join(dir, 'a.mjs'), '--serial'], 'serial', 'scaffold'],
      [['brief', dir, '--strict'], 'strict', 'brief'],
      [['init', dir, '--budget', '5000'], 'budget', 'init'],
      [['claims', dir, '--out', 'x.json'], 'out', 'claims'],
    ]) {
      const c = capture();
      const code = await main(argv, c.io);
      expect(code, argv.join(' ')).not.toBe(3);
      expect(c.lines.err.join('\n'), argv.join(' ')).toContain(`--${opt} has no effect on ${cmd}`);
    }
  });

  it('accepts --claims on brief and baseline and --quiet on every command without warnings', () => {
    for (const cmd of Object.keys(COMMAND_OPTIONS)) {
      expect(COMMAND_OPTIONS[cmd], `${cmd} should accept --quiet`).toContain('quiet');
    }
    expect(COMMAND_OPTIONS.brief).toContain('claims');
    expect(COMMAND_OPTIONS.baseline).toContain('claims');
  });

  it('runs brief --claims, baseline --claims, and --quiet without option warnings', async () => {
    const dir = gitDir();
    writeFileSync(join(dir, 'ev.json'), readFileSync(EVIDENCE));
    writeFileSync(join(dir, 'custom-claims.json'), JSON.stringify({ schemaVersion: 1, claims: [] }));

    const b = capture();
    expect(await main(['baseline', dir, '--evidence', join(dir, 'ev.json'), '--claims', join(dir, 'custom-claims.json'), '--out', join(dir, 'b.json'), '--quiet'], b.io)).toBe(0);
    expect(b.lines.err.join('\n')).not.toMatch(/has no effect/);

    const r = capture();
    expect(await main(['brief', dir, '--evidence', join(dir, 'ev.json'), '--claims', join(dir, 'custom-claims.json'), '--text', '--quiet'], r.io)).toBe(0);
    expect(r.lines.err.join('\n')).not.toMatch(/has no effect/);
  });

  it('refuses extra positional arguments beyond POSITIONAL_LIMITS with exit 3', async () => {
    for (const argv of [
      ['mcp', 'extra'],
      ['status', '.', 'extra'],
      ['probe', '.', 'extra'],
      ['scaffold', 'a.mjs', 'b.mjs'],
    ]) {
      const c = capture();
      expect(await main(argv, c.io), argv.join(' ')).toBe(3);
      expect(c.lines.err.join('\n'), argv.join(' ')).toMatch(/unexpected positional argument/);
    }
  });

  it('declares allowed options and positional limits for every command', () => {
    expect(Object.keys(COMMAND_OPTIONS).sort()).toEqual(Object.keys(POSITIONAL_LIMITS).sort());
    expect(Object.keys(COMMAND_OPTIONS)).toHaveLength(11);
  });
});

describe('the ignore file has no kind that does nothing', () => {
  // `fingerprint` was accepted by the schema and read by nothing: an entry a
  // reviewer approved as "suppress this finding" suppressed nothing, silently.
  // A known finding is accepted in a baseline; the ignore file never touches a
  // verdict. The kind is now refused, naming the kinds that exist.
  it('a fingerprint entry makes the gate exit 2, naming path, claim and fault', async () => {
    const dir = gitDir();
    writeFileSync(join(dir, 'testguard.ignore.json'), JSON.stringify({ schemaVersion: 1, entries: [{ kind: 'fingerprint', pattern: 'a'.repeat(64), reason: 'accepted survivor, for now' }] }));
    const c = capture();
    expect(await main(['gate', dir, '--changed', 'HEAD', '--quiet'], c.io)).toBe(2);
    expect(c.lines.err.join('\n')).toMatch(/testguard\.ignore\.json[\s\S]*\/entries\/0\/kind: must be equal to one of the allowed values: path, claim, fault/);
  });
});

describe('a usage error says what was wrong in one line, never the whole help (#293 review)', () => {
  it('for an unknown option and an unknown command', async () => {
    for (const argv of [['probe', '.', '--bogus-flag'], ['nonsense']]) {
      const err = [];
      const code = await main(argv, { out: () => {}, err: (s) => err.push(s) });
      expect(code).toBe(3);
      expect(err).toHaveLength(2);
      expect(err[1]).toBe("Run 'testguard --help' for usage.");
    }
  });
});

describe('the --runner help line is the list of runners the CLI accepts (#329)', () => {
  it('names every runner, in the order of RUNNER_NAMES, then auto', () => {
    const line = /--runner <name>\s+([^\n]+)/.exec(USAGE)[1];
    expect(line.split('|').map((v) => v.trim())).toEqual([...RUNNER_NAMES, 'auto']);
  });
});
