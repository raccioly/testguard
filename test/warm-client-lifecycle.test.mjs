// @req FR-10
// #260: the client of the long-lived vitest, against a fake child that speaks the same wire. One child serves every run, other words start another, and dispose, reset and a death end it.
// Real processes, small budgets; every pid a test starts is checked and ended by pid, never by name.
import { afterEach, describe, expect, it } from 'vitest';
import { allDead } from './helpers/process-tree.mjs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createWarmSession } from '../src/probe/runners/vitest-warm.mjs';
const SERVER = join(dirname(fileURLToPath(import.meta.url)), 'helpers', 'fake-warm-server.mjs');
const WORDS = ['vitest', 'run'];
const sessions = [];
const open = (options = {}) => { const session = createWarmSession({ projectDir: process.cwd(), serverFile: SERVER, graceMs: 1500, ...options }); sessions.push(session); return session; };
const ask = (session, fake, options = {}) => session.run({ words: WORDS, budgetMs: 5000, request: { fake, ...options.request }, ...options });
afterEach(() => { for (const session of sessions.splice(0)) session.dispose(); });

describe('the warm session client: one child, replaced, ended', () => {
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

  it('a child that dies mid-run is a failed run, never a result, and is replaced', async () => {
    const session = open();
    expect(await ask(session, 'die')).toMatchObject({ ok: false, reason: 'died' });
    expect(session.alive).toBe(false);
    expect(await ask(session, 'ok')).toMatchObject({ ok: true });
  });

  it('other words are another child: the old one is ended first', async () => {
    const session = open();
    await ask(session, 'ok');
    const first = session.pid;
    expect(await session.run({ words: ['vitest', 'run', '--maxWorkers=2'], budgetMs: 5000, request: {} })).toMatchObject({ ok: true });
    expect(await allDead([first])).toBe(true);
    expect(session.pid).not.toBe(first);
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
