// @req FR-10
// #260: a `probe --warm-runner` that is interrupted must not leave a vitest
// process behind. The command is started for real; once a warm server exists
// (seen in the process table, never assumed from a sleep) the command is ended
// with SIGTERM, then with SIGKILL, and the server's pid and its whole tree must
// be gone. The warm tests of the fixture sleep only inside a warm server (the
// server's environment carries TESTGUARD_WARM_WORDS), so the run is in flight.
import { afterAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FIXTURE_GIT } from './helpers/git.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = join(ROOT, 'cli', 'testguard.mjs');
const roots = [];
afterAll(() => { for (const d of roots) rmSync(d, { recursive: true, force: true }); });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const SOURCE = 'export function f(x) {\n  return x + 1;\n}\n';
const TEST = "import { test, expect } from 'vitest';\nimport { f } from '../src/f.mjs';\ntest('f', async () => {\n  if (process.env.TESTGUARD_WARM_WORDS) await new Promise((r) => setTimeout(r, 60_000));\n  expect(f(1)).toBe(2);\n});\n";
const claims = { schemaVersion: 1, claims: [{ id: 'WARM-INT', statement: 'f adds one.', source: { kind: 'spec', ref: 'README.md' }, severity: 'high', producedBy: { producer: 'agent', by: 'test' }, defendedBy: ['test/a.test.mjs'], faults: [{ id: 'WRONG', description: 'wrong', faultClass: 'other', file: 'src/f.mjs', find: '  return x + 1;', replace: '  return x + 9;', producedBy: { producer: 'agent', by: 'test' } }] }] };

function project() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tg-warm-int-')));
  roots.push(dir);
  mkdirSync(join(dir, 'src')); mkdirSync(join(dir, 'test'));
  writeFileSync(join(dir, 'package.json'), '{"name":"warm","private":true,"type":"module"}\n');
  writeFileSync(join(dir, '.gitignore'), 'node_modules\n.testguard\n');
  writeFileSync(join(dir, 'src/f.mjs'), SOURCE);
  writeFileSync(join(dir, 'test/a.test.mjs'), TEST);
  writeFileSync(join(dir, 'testguard.claims.json'), JSON.stringify(claims));
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'), 'dir');
  for (const args of [['init', '-q'], ['add', '-A'], ['commit', '-q', '-m', 'fixture']]) {
    const r = spawnSync('git', [...FIXTURE_GIT, '-c', 'user.email=f@example.invalid', '-c', 'user.name=f', ...args], { cwd: dir, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(r.stderr);
  }
  return dir;
}

const table = () => spawnSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 8 << 20 }).stdout.split('\n')
  .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)).filter(Boolean).map(([, pid, ppid, command]) => ({ pid: Number(pid), ppid: Number(ppid), command }));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** The warm servers started for this project's scratch trees (their command line names the scratch directory). */
const servers = (scratch) => table().filter((row) => row.command.includes('warm-server.mjs') && row.command.includes(scratch));
const treeOf = (rows, root) => { const out = new Set([root]); for (let grew = true; grew;) { grew = false; for (const r of rows) if (out.has(r.ppid) && !out.has(r.pid)) { out.add(r.pid); grew = true; } } return [...out]; };

describe('a probe --warm-runner that is interrupted leaves no vitest process behind', () => {
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    it.concurrent(`${signal} while a warm run is in flight`, async () => {
      const dir = project();
      const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'tg-warm-int-scratch-')));
      roots.push(scratch);
      const child = spawn(process.execPath, [CLI, 'probe', dir, '--warm-runner', '--confirm', '3', '--fault-workers', '1', '--scratch-dir', scratch, '--progress', 'none', '--budget', '120000'], { stdio: 'ignore' });
      const exited = new Promise((resolve) => child.once('exit', (code, sig) => resolve({ code, sig })));
      const deadline = Date.now() + 120_000;
      let seen = [];
      while (seen.length === 0) {
        if (Date.now() > deadline) { child.kill('SIGKILL'); throw new Error('no warm server appeared'); }
        await sleep(100);
        seen = servers(scratch);
      }
      const watched = treeOf(table(), seen[0].pid);
      child.kill(signal);
      await exited;
      // A server of a killed command ends by itself when its stdin closes; a terminated command ends it.
      const gone = Date.now() + 20_000;
      while (watched.some(alive) && Date.now() < gone) await sleep(100);
      expect(watched.filter(alive), 'processes of the warm server that outlived the command').toEqual([]);
      expect(servers(scratch)).toEqual([]);
    }, 180_000);
  }
});
