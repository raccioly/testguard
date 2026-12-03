// @req FR-10
// #260: the client of the long-lived vitest, against a fake child that speaks the same wire. A spent budget ends the whole child, a child that cannot start is a failed run, and a refusal ends it while a rule leaves it.
// Real processes, small budgets; every pid a test starts is checked and ended by pid, never by name.
import { afterEach, describe, expect, it } from 'vitest';
import { alive, allDead } from './helpers/process-tree.mjs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createWarmSession } from '../src/probe/runners/vitest-warm.mjs';
const SERVER = join(dirname(fileURLToPath(import.meta.url)), 'helpers', 'fake-warm-server.mjs');
const WORDS = ['vitest', 'run'];
const sessions = [];
const open = (options = {}) => { const session = createWarmSession({ projectDir: process.cwd(), serverFile: SERVER, graceMs: 1500, ...options }); sessions.push(session); return session; };
const ask = (session, fake, options = {}) => session.run({ words: WORDS, budgetMs: 5000, request: { fake, ...options.request }, ...options });
afterEach(() => { for (const session of sessions.splice(0)) session.dispose(); });

describe('the warm session client: budget, start and refusals', () => {
  it('a run whose budget is spent ends the whole child, and the next run starts another', async () => {
    const session = open();
    await ask(session, 'ok');
    const first = session.pid;
    const started = Date.now();
    // Raced against a clock of the test's own: a client that does not enforce the budget fails here, instead of hanging until the test times out.
    const timedOut = await Promise.race([session.run({ words: WORDS, budgetMs: 400, request: { fake: 'hang' } }), new Promise((done) => setTimeout(() => done('the budget was not enforced'), 3000))]);
    expect(timedOut).toMatchObject({ ok: false, reason: 'timeout' });
    expect(Date.now() - started).toBeLessThan(400 + 3000);
    expect(await allDead([first])).toBe(true);
    expect(session.alive).toBe(false);
    expect(await ask(session, 'ok')).toMatchObject({ ok: true });
    expect(session.pid).not.toBe(first);
  });

  it('a refusal ends the child; a rule (gated) leaves it', async () => {
    const session = open();
    await ask(session, 'ok');
    const pid = session.pid;
    expect(await ask(session, 'gated')).toMatchObject({ ok: false, reason: 'config-target', gated: true });
    expect(alive(pid)).toBe(true);
    expect(session.pid).toBe(pid);
    expect(await ask(session, 'refuse')).toMatchObject({ ok: false, reason: 'stale-module', detail: '/project/src/f.mjs' });
    expect(await allDead([pid])).toBe(true);
  });

  it('a child that cannot start, or never says it is ready, is a failed run', async () => {
    expect(await open().run({ words: ['vitest', 'fake:start-fails'], budgetMs: 5000, request: {} })).toMatchObject({ ok: false, reason: 'start-start-failed', detail: 'cannot load the config' });
    const silent = open();
    expect(await silent.run({ words: ['vitest', 'fake:no-ready'], budgetMs: 400, request: {} })).toMatchObject({ ok: false, reason: 'timeout' });
    expect(silent.alive).toBe(false);
  });
});
