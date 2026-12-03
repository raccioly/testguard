// @req FR-07
// @req FR-14
// Requirements live in docs-canonical/REQUIREMENTS.md; the matrix there must agree with these.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { cpSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, readFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { handle, PROTOCOL_VERSION } from '../src/mcp/server.mjs';
import { TOOLS, TOOL_NAMES } from '../src/mcp/tools.mjs';
import { initProject } from '../src/init/init.mjs';
import { main } from '../src/cli.mjs';
import { validate } from '../spec/lib/validate.mjs';
import { FIXTURE_GIT } from './helpers/git.mjs';
import { withScratchBase } from '../src/scratch-dir.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE = join(ROOT, 'fixtures', 'known-answer');
const BIN = join(ROOT, 'cli', 'testguard.mjs');
const capture = () => {
  const lines = { out: [], err: [] };
  return { lines, io: { out: (s) => lines.out.push(s), err: (s) => lines.err.push(s) } };
};

/** Speak the protocol to a real child process, one JSON object per line. */
function client(cwd, tmp) {
  // A private temp dir: status counts the orphaned scratch entries in the shared one, which another test file can leave there between the two calls.
  const child = spawn(process.execPath, [BIN, 'mcp'], { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp } });
  let buffer = '';
  const pending = [];
  const waiters = [];
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (waiters.length) waiters.shift()(msg);
      else pending.push(msg);
    }
  });
  let id = 0;
  return {
    child,
    request(method, params) {
      const mine = ++id;
      const answer = new Promise((res) => (pending.length ? res(pending.shift()) : waiters.push(res)));
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: mine, method, ...(params ? { params } : {}) }) + '\n');
      return answer;
    },
    notify(method) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');
    },
    stop() {
      child.stdin.end();
      return new Promise((res) => child.on('close', res));
    },
  };
}

describe('the tools agree with the CLI, on a real project', () => {
  let scratch;
  let scratchTmp;
  let c;

  beforeAll(async () => {
    scratch = mkdtempSync(join(tmpdir(), 'tg-mcp-'));
    cpSync(FIXTURE, scratch, { recursive: true, filter: (s) => !/node_modules|\.flake-counter|\.testguard/.test(s) });
    // MCP protocol tests need the unprobed state; the known-answer fixture's
    // intentional bad anchors belong to probe acceptance, not this scenario.
    const claimsPath = join(scratch, 'testguard.claims.json');
    const claims = JSON.parse(readFileSync(claimsPath, 'utf8'));
    const anchors = claims.claims.find((claim) => claim.id === 'REDACT-005').faults;
    anchors[0].find = 'if (rule.id === id) return rule;';
    anchors[0].replace = 'if (rule.id === id) return rules[0];';
    anchors[1].find = '  return null;\n}\n\n/** Compile all rules.';
    anchors[1].replace = '  return rules[0];\n}\n\n/** Compile all rules.';
    delete anchors[1].expectHits;
    writeFileSync(claimsPath, JSON.stringify(claims, null, 2) + '\n');
    symlinkSync(join(ROOT, 'node_modules'), join(scratch, 'node_modules'), 'dir');
    const g = (...args) => {
      const r = spawnSync('git', [...FIXTURE_GIT, '-c', 'user.email=m@example.invalid', '-c', 'user.name=m', ...args], { cwd: scratch, encoding: 'utf8' });
      if (r.status !== 0) throw new Error(r.stderr);
    };
    g('init', '-q');
    g('add', '-A');
    g('commit', '-q', '-m', 'fixture');
    scratchTmp = mkdtempSync(join(tmpdir(), 'tg-mcp-tmp-'));
    c = client(scratch, scratchTmp);
    await c.request('initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {} });
    c.notify('notifications/initialized');
  }, 120_000);

  afterAll(async () => {
    if (c) await c.stop();
    if (scratch) rmSync(scratch, { recursive: true, force: true });
    if (scratchTmp) rmSync(scratchTmp, { recursive: true, force: true });
  });

  const call = async (name, args = {}) => {
    const r = await c.request('tools/call', { name, arguments: { dir: scratch, ...args } });
    expect(r.result.isError, JSON.stringify(r.result).slice(0, 300)).toBe(false);
    return r.result.structuredContent;
  };

  it('testguard_status returns the same conforming document the CLI prints', async () => {
    const viaMcp = await call('testguard_status');
    expect(validate('status', viaMcp).errors).toEqual([]);
    const { lines, io } = capture();
    await withScratchBase(scratchTmp, () => main(['status', scratch, '--json'], io));
    const viaCli = JSON.parse(lines.out.join('\n'));
    // generatedAt differs by construction; everything that matters must not
    expect({ ...viaMcp, generatedAt: null, tool: null }).toEqual({ ...viaCli, generatedAt: null, tool: null });
    expect(viaMcp.state).toBe('unprobed');
    expect(viaMcp.next.action).toBe('probe');
  });

  it('testguard_next_command hands back the shell line and never runs it', async () => {
    const next = await call('testguard_next_command');
    expect(next).toMatchObject({ state: 'unprobed', action: 'probe', command: 'testguard probe' });
    expect(next.why).toMatch(/never been probed/);
    // nothing was executed: no evidence appeared
    const after = await call('testguard_status');
    expect(after.state).toBe('unprobed');
  });

  it('testguard_claims returns the claims file with drift, and reports a removed claim when given a ref', async () => {
    const before = await call('testguard_claims');
    expect(before.claims.claims.length).toBeGreaterThan(5);
    expect(before.drift.undeclared).toEqual([]);
    const claimsPath = join(scratch, 'testguard.claims.json');
    const doc = JSON.parse(readFileSync(claimsPath, 'utf8'));
    const kept = doc.claims.filter((x) => x.id !== 'REDACT-004');
    writeFileSync(claimsPath, JSON.stringify({ ...doc, claims: kept }, null, 2) + '\n');
    try {
      const after = await call('testguard_claims', { since: 'HEAD' });
      expect(after.removed.findings).toEqual([{ kind: 'removed-claim', claimId: 'REDACT-004', severity: 'medium', faults: ['F1'] }]);
    } finally {
      writeFileSync(claimsPath, JSON.stringify(doc, null, 2) + '\n');
    }
  });

  it('testguard_brief and testguard_evidence say honestly that nothing has been probed yet', async () => {
    const brief = await call('testguard_brief');
    expect(brief.note).toMatch(/nothing has been probed yet/);
    const evidence = await call('testguard_evidence');
    expect(evidence.note).toMatch(/run a probe first/);
  });

  it('after a probe, brief and evidence carry the findings, and evidence filters by claim', async () => {
    const { io } = capture();
    // One claim's evidence, put where the tools read it. (A --claim run reaches
    // the canonical file only by converging into evidence already there, #293.)
    await main(['probe', scratch, '--claim', 'REDACT-001', '--budget', '30000', '--no-escalate', '--quiet', '--out', join(scratch, '.testguard', 'one-claim.json')], io);
    copyFileSync(join(scratch, '.testguard', 'one-claim.json'), join(scratch, '.testguard', 'evidence.json'));
    const brief = await call('testguard_brief', { max: 3 });
    expect(validate('brief', brief).errors).toEqual([]);
    expect(brief.items.length).toBeGreaterThan(0);
    expect(brief.items.length).toBeLessThanOrEqual(3);
    const all = await call('testguard_evidence');
    expect(validate('evidence', all).errors).toEqual([]);
    const one = await call('testguard_evidence', { claim: 'REDACT-001', fault: 'F1' });
    expect(one.records).toHaveLength(1);
    expect(one.records[0].claim.id).toBe('REDACT-001');
    expect(one.filtered).toEqual({ claim: 'REDACT-001', fault: 'F1' });
  }, 180_000);
});

describe('init --mcp', () => {
  it('prints config for Claude Code, Cursor and Codex and writes no harness file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tg-mcp-init-'));
    const r = initProject({ projectDir: dir, mcp: true });
    const keys = Object.keys(r.mcpConfig);
    expect(keys).toHaveLength(3);
    expect(keys.join(' ')).toMatch(/Claude Code.*Cursor.*Codex/s);
    expect(r.mcpConfig[keys[0]].mcpServers.testguard).toEqual({ command: 'npx', args: ['-y', 'testguard-cli@0.0.0', 'mcp'] });
    // printed, never written: a harness config is the person's file
    expect(r.done.some((d) => /mcp\.json|config\.toml/.test(d))).toBe(false);
    expect(initProject({ projectDir: dir }).mcpConfig).toBeUndefined();
  });
});
