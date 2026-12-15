// A stand-in for src/probe/runners/vitest/warm-server.mjs: the same wire (JSON
// lines on stdin, nonce-carrying replies on fd 3), no vitest. What a run does
// is named by `request.fake`, so a test can make it answer, hang, crash,
// refuse, shout on stdout or write a reply without the nonce.
import { spawn } from 'node:child_process';
import { writeFileSync, writeSync } from 'node:fs';

const [, , , nonce] = process.argv;
const send = (message, withNonce = true) => writeSync(3, `${JSON.stringify(withNonce ? { nonce, ...message } : message)}\n`);
const words = JSON.parse(process.env.TESTGUARD_WARM_WORDS ?? '[]');
// The environment the process STARTED with (vitest resolves its API token there, before any run applies its own).
const startEnv = { XDG_DATA_HOME: process.env.XDG_DATA_HOME, TMPDIR: process.env.TMPDIR };
if (words.includes('fake:start-fails')) { send({ type: 'start-failed', detail: 'cannot load the config' }); process.exit(1); }
if (words.includes('fake:no-ready')) setInterval(() => {}, 1000);
else send({ type: 'ready', pid: process.pid, vitestDir: process.env.FAKE_VITEST_DIR ?? '/nowhere', configFiles: ['/project/vitest.config.ts'] });

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    const request = JSON.parse(line);
    if (request.type === 'close') process.exit(0);
    const { id } = request;
    switch (request.fake) {
      case 'hang': for (;;) { /* a synchronous loop: no reply can ever come */ } // eslint-disable-line no-constant-condition
      case 'die': process.exit(3); break;
      case 'refuse': send({ id, ok: false, reason: 'stale-module', detail: '/project/src/f.mjs' }); break;
      case 'gated': send({ id, ok: false, reason: 'config-target', gated: true }); break;
      case 'noise':
        process.stdout.write(`${JSON.stringify({ nonce: 'someone-else', id, ok: false, reason: 'spoofed' })}\n`);
        send({ id, ok: false, reason: 'spoofed-no-nonce' }, false);
        send({ id, ok: true, durationMs: 5, pid: process.pid });
        break;
      case 'env': writeFileSync(request.out, JSON.stringify(startEnv)); send({ id, ok: true, durationMs: 1, pid: process.pid }); break;
      case 'overflow': writeSync(3, `${'x'.repeat(2 * 1024 * 1024)}\n`); break;
      case 'orphan': {
        const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
        send({ id, ok: true, durationMs: 1, pid: process.pid, grandchild: child.pid });
        break;
      }
      default: send({ id, ok: true, durationMs: 5, pid: process.pid, echo: request.echo });
    }
  }
});
