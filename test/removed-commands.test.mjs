import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../src/cli.mjs';
import { readProjectConfig } from '../src/config/project-config.mjs';

const dirs = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true }); });

function capture() {
  const out = [];
  const err = [];
  return { out, err, io: { out: (s) => out.push(s), err: (s) => err.push(s) } };
}

describe('0.27.0 removed commands, flags, and runners give explicit migration guidance', () => {
  it('exits 3 with "removed in 0.27.0; use ..." for sweep, concerns, and replay', async () => {
    for (const cmd of ['sweep', 'concerns', 'replay']) {
      const c = capture();
      expect(await main([cmd], c.io), cmd).toBe(3);
      expect(c.err.join('\n'), cmd).toMatch(/removed in 0\.27\.0; use /);
    }
  });

  it('exits 3 with "removed in 0.27.0; ..." for claims --annotate/--apply and scaffold --into/--from-document/--from-fix', async () => {
    for (const argv of [
      ['claims', '.', '--annotate'],
      ['claims', '.', '--apply'],
      ['scaffold', 'src/a.mjs', '--into', 'claims.json'],
      ['scaffold', 'src/a.mjs', '--from-document', 'spec.md'],
      ['scaffold', 'src/a.mjs', '--from-fix', 'deadbeef'],
    ]) {
      const c = capture();
      expect(await main(argv, c.io), argv.join(' ')).toBe(3);
      expect(c.err.join('\n'), argv.join(' ')).toMatch(/removed in 0\.27\.0; /);
    }
  });

  it('exits 3 with --runner-cmd ... --report-format junit guidance for --runner maven, gradle, and karma', async () => {
    for (const runner of ['maven', 'gradle', 'karma']) {
      const c = capture();
      expect(await main(['probe', '.', '--runner', runner], c.io), runner).toBe(3);
      const msg = c.err.join('\n');
      expect(msg, runner).toContain(runner);
      expect(msg, runner).toContain('--runner-cmd');
      expect(msg, runner).toContain('--report-format junit');
    }
  });

  it('throws a UsageError naming --runner-cmd and --report-format junit when testguard.config.json uses maven, gradle, or karma', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tg-cfg-rm-'));
    dirs.push(dir);
    for (const runner of ['maven', 'gradle', 'karma']) {
      writeFileSync(join(dir, 'testguard.config.json'), JSON.stringify({ schemaVersion: 1, runner }));
      expect(() => readProjectConfig(dir)).toThrow(/--runner-cmd[\s\S]*--report-format junit/);
    }
  });
});
