// Shared by test/warm-client-*.test.mjs: a session against the fake child that speaks the warm wire.
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createWarmSession } from '../../src/probe/runners/vitest-warm.mjs';

export const SERVER = join(dirname(fileURLToPath(import.meta.url)), 'fake-warm-server.mjs');
export const WORDS = ['vitest', 'run'];
const sessions = [];
export const open = (options = {}) => { const session = createWarmSession({ projectDir: process.cwd(), serverFile: SERVER, graceMs: 1500, ...options }); sessions.push(session); return session; };
export const ask = (session, fake, options = {}) => session.run({ words: WORDS, budgetMs: 5000, request: { fake, ...options.request }, ...options });
export const disposeAll = () => { for (const session of sessions.splice(0)) session.dispose(); };
