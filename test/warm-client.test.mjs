// @req FR-10
// #260: the client of the long-lived vitest, against a fake child that speaks
// the same wire. Real processes, small budgets; every pid a test starts is
// checked and ended by pid, never by name.
import { afterEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createWarmSession, MAX_LINE_BYTES } from '../src/probe/runners/vitest-warm.mjs';
import { alive, allDead } from './helpers/process-tree.mjs';

const SERVER = join(dirname(fileURLToPath(import.meta.url)), 'helpers', 'fake-warm-server.mjs');
const WORDS = ['vitest', 'run'];
const sessions = [];
const open = (options = {}) => { const session = createWarmSession({ projectDir: process.cwd(), serverFile: SERVER, graceMs: 1500, ...options }); sessions.push(session); return session; };
const ask = (session, fake, options = {}) => session.run({ words: WORDS, budgetMs: 5000, request: { fake, ...options.request }, ...options });
afterEach(() => { for (const session of sessions.splice(0)) session.dispose(); });

describe('the warm session client', () => {
  it('starts one child at the first run and serves every later run with it', async () => {
    const session = open();
    expect(session.alive).toBe(false);
    expect(await ask(session, 'ok')).toMatchObject({ ok: true });
    const pid = session.pid;
    expect(pid).toBeGreaterThan(0);
    expect(await ask(session, 'ok')).toMatchObject({ ok: true });
    expect(session.pid).toBe(pid);
    expect(session.started).toBe(1);
    expect(session.configFiles).toEqual(['/project/vitest.config.ts']);
  });

  it('reads a reply only when it carries the nonce of this child', async () => {
    const session = open();
    expect(await ask(session, 'noise')).toMatchObject({ ok: true });
  });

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

  it('a child that dies mid-run is a failed run, never a result, and is replaced', async () => {
    const session = open();
    expect(await ask(session, 'die')).toMatchObject({ ok: false, reason: 'died' });
    expect(session.alive).toBe(false);
    expect(await ask(session, 'ok')).toMatchObject({ ok: true });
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

  it('other words are another child: the old one is ended first', async () => {
    const session = open();
    await ask(session, 'ok');
    const first = session.pid;
    expect(await session.run({ words: ['vitest', 'run', '--maxWorkers=2'], budgetMs: 5000, request: {} })).toMatchObject({ ok: true });
    expect(await allDead([first])).toBe(true);
    expect(session.pid).not.toBe(first);
  });

  it('a child that cannot start, or never says it is ready, is a failed run', async () => {
    expect(await open().run({ words: ['vitest', 'fake:start-fails'], budgetMs: 5000, request: {} })).toMatchObject({ ok: false, reason: 'start-start-failed', detail: 'cannot load the config' });
    const silent = open();
    expect(await silent.run({ words: ['vitest', 'fake:no-ready'], budgetMs: 400, request: {} })).toMatchObject({ ok: false, reason: 'timeout' });
    expect(silent.alive).toBe(false);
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

  it('dispose ends the child and everything it started, at once, and later runs are refused', async () => {
    const session = open();
    const reply = await ask(session, 'orphan');
    expect(reply.ok).toBe(true);
    const pid = session.pid;
    session.dispose();
    expect(await allDead([pid], 3000)).toBe(true);
    expect(session.alive).toBe(false);
    expect(await ask(session, 'ok')).toMatchObject({ ok: false, reason: 'disposed' });
  });

  it('reset ends the child and confirms its tree is gone; the next run starts another', async () => {
    const session = open();
    await ask(session, 'ok');
    const pid = session.pid;
    await session.reset();
    expect(await allDead([pid])).toBe(true);
    await ask(session, 'ok');
    expect(session.pid).not.toBe(pid);
  });
});
