// @req FR-10
// #260: the client of the long-lived vitest, against a fake child that speaks the same wire. A reply counts only with this child's nonce, a line over the limit breaks the child, and a child running another vitest is refused.
// Real processes, small budgets; every pid a test starts is checked and ended by pid, never by name.
import { afterEach, describe, expect, it } from 'vitest';
import { MAX_LINE_BYTES } from '../src/probe/runners/vitest-warm.mjs';
import { ask, disposeAll, open } from './helpers/warm-client-harness.mjs';

afterEach(disposeAll);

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
