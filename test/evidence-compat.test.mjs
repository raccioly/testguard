import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validate } from '../spec/lib/validate.mjs';
import { main } from '../src/cli.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PERSISTENCE_EXAMPLE = join(ROOT, 'spec', 'conformance', 'examples', 'evidence-persistence-signal.json');
const dirs = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true }); });

describe('v0.26.x evidence backward compatibility (deprecated persistence-payload-unasserted)', () => {
  it('validates examples/evidence-persistence-signal.json with counts and specifiers intact', () => {
    const doc = JSON.parse(readFileSync(PERSISTENCE_EXAMPLE, 'utf8'));
    expect(validate('evidence', doc).errors).toEqual([]);
  });

  it('rejects malformed deprecated persistence-payload-unasserted signals', () => {
    const base = JSON.parse(readFileSync(PERSISTENCE_EXAMPLE, 'utf8'));
    const noReason = structuredClone(base);
    delete noReason.records[0].defenders.signals[0].reason;
    expect(validate('evidence', noReason).ok).toBe(false);

    const notResolved = structuredClone(base);
    notResolved.records[0].defenders.resolved = ['test/other.test.mjs'];
    expect(validate('evidence', notResolved).ok).toBe(false);
  });

  it('brief --text --evidence exits 0 on a v0.26.x evidence file with persistence-payload-unasserted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tg-ev-compat-'));
    dirs.push(dir);
    const evPath = join(dir, 'evidence-v026.json');
    writeFileSync(evPath, readFileSync(PERSISTENCE_EXAMPLE, 'utf8'));
    const out = [];
    const err = [];
    const code = await main(['brief', dir, '--text', '--evidence', evPath], {
      out: (s) => out.push(s),
      err: (s) => err.push(s),
    });
    expect(code).toBe(0);
    expect(out.join('\n')).toContain('SAVE-001');
  });
});
