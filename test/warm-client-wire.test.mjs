// @req FR-10
// #260: the client of the long-lived vitest, against a fake child that speaks the same wire. A reply counts only with this child's nonce, a line over the limit breaks the child, and a child running another vitest is refused.
// Real processes, small budgets; every pid a test starts is checked and ended by pid, never by name.
import { afterEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createWarmSession, MAX_LINE_BYTES } from '../src/probe/runners/vitest-warm.mjs';
const SERVER = join(dirname(fileURLToPath(import.meta.url)), 'helpers', 'fake-warm-server.mjs');
const WORDS = ['vitest', 'run'];
const sessions = [];
const open = (options = {}) => { const session = createWarmSession({ projectDir: process.cwd(), serverFile: SERVER, graceMs: 1500, ...options }); sessions.push(session); return session; };
const ask = (session, fake, options = {}) => session.run({ words: WORDS, budgetMs: 5000, request: { fake, ...options.request }, ...options });
afterEach(() => { for (const session of sessions.splice(0)) session.dispose(); });

describe('the warm session client: what the wire carries', () => {
  it('reads a reply only when it carries the nonce of this child', async () => {
    const session = open();
    expect(await ask(session, 'noise')).toMatchObject({ ok: true });
  });

  it('a reply longer than the limit is a broken child', async () => {
    expect(MAX_LINE_BYTES).toBe(1024 * 1024);
    const session = open();
    // A short budget: a client without the cap waits for a line end that never comes, and fails on the reason, inside the test's own time.
    expect(await ask(session, 'overflow', { budgetMs: 2000 })).toMatchObject({ ok: false, reason: 'overflow' });
    expect(session.alive).toBe(false);
  });

  it('refuses a child that runs another vitest than the fresh command line would', async () => {
    const session = open({ vitestDir: '/somewhere/else', env: { FAKE_VITEST_DIR: '/elsewhere' } });
    expect(await ask(session, 'ok')).toMatchObject({ ok: false, reason: 'other-vitest' });
    expect(session.alive).toBe(false);
  });
});
