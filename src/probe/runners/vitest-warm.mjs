// The client of the long-lived vitest process (#260, `--warm-runner`): one
// session per scratch tree, one child process at a time, created at the first
// run that is served warm. GATE-SEMANTICS.md, "A warm vitest runner".
//
// The wire is line-delimited JSON: requests on the child's stdin, replies on
// its file descriptor 3, each reply carrying a nonce this client chose. A line
// without the nonce (a user's console.log) is never read as a reply. Every
// request has the run budget as a hard limit, enforced HERE, because the child
// may be stuck in a synchronous loop and unable to answer; on expiry the whole
// process tree is ended.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { childScope } from '../../scratch-dir.mjs';
import { workerEnv } from '../worker-env.mjs';
import { compileCacheEnv } from './compile-cache.mjs';
import { registerChild } from './lifecycle.mjs';
import { processRows, terminateProcessTree } from './process-tree.mjs';
import { BUDGET_GRACE_MS, confirmTreeDead } from './shared.mjs';

export const WARM_SERVER = join(dirname(fileURLToPath(import.meta.url)), 'vitest', 'warm-server.mjs');
/** The longest reply line the client reads; a longer one is a broken child. */
export const MAX_LINE_BYTES = 1024 * 1024;

const real = (path) => { try { return realpathSync(path); } catch { return path; } };

/**
 * One tree's warm session. `serverFile` is the child's script (a test passes a
 * fake one); `words` is `['vitest', 'run', ...options]`, the key of the child:
 * a run with other words ends it and starts another.
 *
 * `run({ words, budgetMs, request })` resolves to `{ ok: true, durationMs }`, or
 * `{ ok: false, reason, gated?, detail? }` after ending the child. It never
 * rejects: a child that died, did not answer or answered nonsense is a reason.
 */
export function createWarmSession({ projectDir, vitestDir, serverFile = WARM_SERVER, env = {}, graceMs = BUDGET_GRACE_MS, processList = processRows } = {}) {
  let server = null; // { child, key, nonce, pending, ready, waiters, closed }
  let counter = 0;
  const session = { configFiles: [], started: 0, disposed: false };

  const endServer = () => {
    const current = server;
    server = null;
    if (!current) return undefined;
    current.closed = true;
    const signaled = terminateProcessTree(current.child, { list: processList });
    return { current, signaled };
  };

  /** Ends the child and confirms its tree is gone. Resolves whether it could be confirmed. */
  const teardown = async () => {
    const ended = endServer();
    if (!ended) return { confirmed: true };
    const deadline = Date.now() + graceMs;
    try {
      const alive = await confirmTreeDead(ended.current.child, ended.signaled, { deadline, list: processList });
      return { confirmed: alive.alive === 0 && !alive.unlisted };
    } catch {
      return { confirmed: false };
    }
  };

  function spawnServer(words) {
    const nonce = randomBytes(12).toString('hex');
    // The same private temp and data directory a fresh runner gets (scratch-dir.mjs): vitest writes its API token
    // under XDG_DATA_HOME when it starts, and a warm process must not write it into the caller's home either.
    const scope = childScope();
    let child;
    try {
      child = spawn(process.execPath, [serverFile, projectDir, nonce], {
        cwd: projectDir,
        stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        env: { ...process.env, CI: '1', FORCE_COLOR: '0', ...compileCacheEnv(), ...workerEnv(), ...env, ...scope.env, TESTGUARD_WARM_WORDS: JSON.stringify(words) },
      });
    } catch (error) {
      scope.dispose();
      throw error;
    }
    child.once('close', () => scope.dispose());
    const current = { child, key: JSON.stringify(words), nonce, listeners: new Set(), closed: false, stderr: '' };
    registerChild(child, () => terminateProcessTree(child));
    child.stdout.resume(); // vitest's and the tests' own output: drained, never read as protocol
    child.stdin.on('error', () => {});
    child.stderr.on('data', (data) => { current.stderr = (current.stderr + String(data)).slice(-4096); });
    child.on('error', (error) => { current.stderr += error.message; });
    let buffer = '';
    child.stdio[3].on('data', (chunk) => {
      buffer += chunk;
      if (buffer.length > MAX_LINE_BYTES) { buffer = ''; for (const listener of current.listeners) listener({ type: 'overflow' }); return; }
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message?.nonce !== nonce) continue;
        for (const listener of [...current.listeners]) listener(message);
      }
    });
    child.stdio[3].setEncoding('utf8');
    child.once('close', () => { for (const listener of [...current.listeners]) listener({ type: 'closed' }); });
    server = current;
    session.started += 1;
    return current;
  }

  /** Waits for the first message `accept` takes, until `deadline`; resolves `{ message }` or `{ failure }`. */
  const wait = (current, accept, deadline) => new Promise((resolve) => {
    let timer;
    const done = (value) => { clearTimeout(timer); current.listeners.delete(listener); resolve(value); };
    const listener = (message) => {
      if (message.type === 'closed') return done({ failure: 'died' });
      if (message.type === 'overflow') return done({ failure: 'overflow' });
      if (message.type === 'start-failed') return done({ failure: 'start-failed', detail: message.detail });
      const taken = accept(message);
      if (taken !== undefined) done({ message: taken });
    };
    current.listeners.add(listener);
    timer = setTimeout(() => done({ failure: 'timeout' }), Math.max(1, deadline - Date.now()));
    if (current.closed || current.child.exitCode !== null) done({ failure: 'died' });
  });

  Object.defineProperties(session, {
    /** Is a child alive right now (so the next run does not pay its start)? */
    alive: { get: () => server !== null },
    /** The child's pid, while there is one. */
    pid: { get: () => server?.child.pid },
  });
  return Object.assign(session, {
    async run({ words, budgetMs, request }) {
      if (session.disposed) return { ok: false, reason: 'disposed' };
      const deadline = Date.now() + budgetMs;
      const fail = async (reason, extra = {}) => {
        const { confirmed } = await teardown();
        return { ok: false, reason, ...(confirmed ? {} : { unconfirmed: true }), ...extra };
      };
      if (server && server.key !== JSON.stringify(words)) await teardown();
      if (!server) {
        const current = spawnServer(words);
        const ready = await wait(current, (message) => (message.type === 'ready' ? message : undefined), deadline);
        if (ready.failure) return fail(ready.failure === 'timeout' ? 'timeout' : `start-${ready.failure}`, { detail: ready.detail ?? current.stderr.trim().split('\n').slice(-1)[0] });
        if (vitestDir !== undefined && real(ready.message.vitestDir) !== real(vitestDir)) return fail('other-vitest', { detail: ready.message.vitestDir });
        session.configFiles = ready.message.configFiles ?? [];
      }
      const current = server;
      const id = ++counter;
      try {
        current.child.stdin.write(`${JSON.stringify({ type: 'run', id, ...request })}\n`);
      } catch {
        return fail('died');
      }
      const answer = await wait(current, (message) => (message.id === id ? message : undefined), deadline);
      if (answer.failure) return fail(answer.failure, { detail: current.stderr.trim().split('\n').slice(-1)[0] });
      const { message } = answer;
      if (message.ok !== true) {
        // A rule (the fault is in the configuration) leaves the child as it is; anything else ends it.
        if (message.gated) return { ok: false, reason: message.reason, gated: true, detail: message.detail };
        return fail(message.reason ?? 'error', { detail: message.detail });
      }
      return { ok: true, durationMs: message.durationMs, invalidated: message.invalidated, verified: message.verified };
    },
    /** Ends the child (a run the caller could not use) and confirms its tree is gone; the next run starts another. */
    async reset() { await teardown(); },
    /** Ends the child's whole process tree now. Synchronous: callers remove the tree right after. */
    dispose() {
      session.disposed = true;
      endServer();
    },
  });
}
