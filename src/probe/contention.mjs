import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

/**
 * Concurrent test runners (issue #26).
 *
 * A probe runs the defenders 3× clean and 3× with each fault applied. Heavy
 * suites time out under parallel CPU load, and a timeout is a verdict —
 * `TIMEOUT` or `FLAKY-DEFENDER` — that says nothing about the claim. A field
 * report serialised everything by hand for exactly this reason. We cannot
 * prevent the contention, but we can name it: warn before the first run, and
 * record it on the evidence so a later reader of a flaky verdict knows the
 * run was contended.
 *
 * Best effort by design: the detector never fails a probe, and a process list
 * it cannot read is simply no detection.
 *
 * A runner that is merely running is not load (#301): an editor's test server
 * or a watch mode sits idle for hours. So detection also measures what each
 * runner costs, and only runners that really use the CPU make the machine
 * `busy`, which is what lowers an automatic fault-worker count.
 */

const RUNNER_RE = /\b(vitest|jest|playwright|mocha|ava|karma|cypress)\b/i;
// Our own child processes and this process are not contention.
const SELF_RE = /testguard/i;

/**
 * A runner loads the CPU when it uses at least this share of ONE core. Below it
 * a runner is a watcher waiting for a file change: a few percent of one core,
 * which a fault worker's own test run does not feel.
 */
export const BUSY_RUNNER_PERCENT = 10;
/**
 * The machine is contended when the runners that load it use at least this
 * much of one core together. One runner at 25% or two at 13% take a quarter of
 * a core from the fan-out; several watchers at 6% each (a handful of editor
 * windows) do not, because only loading runners are summed. Measured on a
 * clean machine, an idle watcher used under 1%.
 */
export const CONTENDED_PERCENT = 25;
/** How long Linux watches `/proc/<pid>/stat` change. Long enough for a ratio, short enough to be unnoticed. */
export const SAMPLE_WINDOW_MS = 250;

/**
 * Is this pid still running? Signal 0 checks for the process without touching
 * it: ESRCH means gone, EPERM means alive but not ours. Injectable for tests.
 */
export function defaultAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM';
  }
}

/** Rows of the process table as `{ pid, command }`, or [] when it cannot be read. */
export function processList({ platform = process.platform, run = spawnSync } = {}) {
  try {
    const r = platform === 'win32'
      ? run('wmic', ['process', 'get', 'ProcessId,CommandLine', '/format:csv'], { encoding: 'utf8', timeout: 5000 })
      : run('ps', ['-Ao', 'pid=,ppid=,stat=,args='], { encoding: 'utf8', timeout: 5000 });
    if (r.status !== 0 || !r.stdout) return [];
    return r.stdout.split('\n').map((line) => {
      if (platform !== 'win32') {
        const row = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
        if (row) return { pid: Number(row[1]), ppid: Number(row[2]), stat: row[3], command: row[4].trim() };
      }
      const m = platform === 'win32' ? /^[^,]*,(.*),(\d+)\s*$/.exec(line) : /^\s*(\d+)\s+(.*)$/.exec(line);
      if (!m) return null;
      const [pid, command] = platform === 'win32' ? [m[2], m[1]] : [m[1], m[2]];
      return { pid: Number(pid), command: command.trim() };
    }).filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * utime + stime, in clock ticks, from the text of `/proc/<pid>/stat`, or null.
 * The command name is in parentheses and may hold spaces and parentheses, so
 * the fields are counted from the last `)`: state is the first after it, and
 * utime and stime are the twelfth and thirteenth.
 */
export function parseProcStat(text) {
  if (typeof text !== 'string') return null;
  const end = text.lastIndexOf(')');
  if (end < 0) return null;
  const fields = text.slice(end + 1).trim().split(/\s+/);
  const utime = Number(fields[11]);
  const stime = Number(fields[12]);
  return fields.length > 12 && Number.isFinite(utime) && Number.isFinite(stime) ? utime + stime : null;
}

/** `ps -o pid=,%cpu=` rows as a Map of pid to percent of one core; any other line is skipped. */
export function parsePsCpu(stdout) {
  const out = new Map();
  for (const line of String(stdout ?? '').split('\n')) {
    const m = /^\s*(\d+)\s+(\d+(?:\.\d+)?)\s*$/.exec(line);
    if (m) out.set(Number(m[1]), Number(m[2]));
  }
  return out;
}

const defaultReadStat = (pid) => {
  try { return readFileSync(`/proc/${pid}/stat`, 'utf8'); } catch { return null; }
};
// A synchronous pause: the detector is called from synchronous code, and the
// probe has not started any run yet (or, for a timeout note, has just ended one).
const defaultSleep = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
let cachedHz;
const clockTicksPerSecond = () => {
  if (cachedHz) return cachedHz;
  try {
    const r = spawnSync('getconf', ['CLK_TCK'], { encoding: 'utf8', timeout: 2000 });
    const hz = Number(String(r.stdout).trim());
    cachedHz = r.status === 0 && Number.isFinite(hz) && hz > 0 ? hz : 100;
  } catch { cachedHz = 100; }
  return cachedHz;
};

/**
 * What each pid costs right now, as a percent of one core: a Map of pid to a
 * number, or to null when it could not be measured. Never throws.
 *
 * - Linux: `/proc/<pid>/stat` read twice over `SAMPLE_WINDOW_MS`, ticks over
 *   the elapsed time. An average over the window, not over the process's life.
 * - macOS: `ps -o %cpu=`, a decaying average over the last moments.
 * - Anything else: unknown. Unknown is treated as busy by the caller; never
 *   optimistic.
 *
 * Every dependency is a parameter, so a test measures without a process.
 */
export function sampleCpu(pids, {
  platform = process.platform, run = spawnSync, readStat = defaultReadStat,
  now = () => performance.now(), sleep = defaultSleep, hz,
} = {}) {
  const out = new Map(pids.map((pid) => [pid, null]));
  try {
    if (platform === 'linux') {
      const before = new Map(pids.map((pid) => [pid, parseProcStat(readStat(pid))]));
      if (![...before.values()].some((t) => t !== null)) return out;
      const start = now();
      sleep(SAMPLE_WINDOW_MS);
      const elapsedMs = now() - start;
      const ticksPerSecond = hz ?? clockTicksPerSecond();
      for (const pid of pids) {
        const first = before.get(pid);
        const second = first === null ? null : parseProcStat(readStat(pid));
        if (first !== null && second !== null && elapsedMs > 0 && second >= first) {
          out.set(pid, ((second - first) / ticksPerSecond) / (elapsedMs / 1000) * 100);
        }
      }
    } else if (platform === 'darwin') {
      // `ps` exits 1 when one of the pids is gone but still lists the others.
      const r = run('ps', ['-o', 'pid=,%cpu=', '-p', pids.join(',')], { encoding: 'utf8', timeout: 5000 });
      for (const [pid, cpu] of parsePsCpu(r?.stdout)) if (out.has(pid)) out.set(pid, cpu);
    }
  } catch {
    // best effort: whatever was not measured stays unknown
  }
  return out;
}

/**
 * Do these runners, measured as percent of one core each (`null` when not
 * measured), contend with the fan-out? A runner counts when it uses at least
 * `BUSY_RUNNER_PERCENT`; the machine is contended when those add up to at
 * least `CONTENDED_PERCENT`. A runner that could not be measured counts as
 * busy on its own: unknown never rounds toward "idle".
 */
export function contendedBy(cpus) {
  let loading = 0;
  for (const cpu of cpus) {
    if (typeof cpu !== 'number' || !Number.isFinite(cpu)) return true;
    if (cpu >= BUSY_RUNNER_PERCENT) loading += cpu;
  }
  return loading >= CONTENDED_PERCENT;
}

/** The part of a contention result that goes into the evidence: which runners were there, not what they cost. */
export const recordedContention = (c) => ({ detected: true, runners: c.runners.map(({ pid, command }) => ({ pid, command })) });

/**
 * Test runners already running, other than ours. Returns
 * `{ detected, busy, runners: [{ pid, command, cpu }] }`. `detected` means a
 * runner is running (false when nothing was found or the process list could
 * not be read); `cpu` is its percent of one core, null when unmeasured; `busy`
 * is whether they really load the CPU (see `contendedBy`). `sample(pids)`
 * returns a Map of pid to cpu and defaults to `sampleCpu`.
 */
export function detectContention({ self = process.pid, alive = defaultAlive, sample, ...opts } = {}) {
  const rows = processList(opts);
  const owned = new Set([self]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      if (owned.has(row.ppid) && !owned.has(row.pid)) { owned.add(row.pid); changed = true; }
    }
  }
  const ancestors = new Set();
  let parent = rows.find((row) => row.pid === self)?.ppid;
  while (parent && !ancestors.has(parent)) {
    ancestors.add(parent);
    parent = rows.find((row) => row.pid === parent)?.ppid;
  }
  const runners = rows
    .filter((p) => !owned.has(p.pid) && !ancestors.has(p.pid) && !p.stat?.startsWith('Z') && RUNNER_RE.test(p.command) && (p.ppid !== undefined || !SELF_RE.test(p.command)))
    // `ps` lists the grep/ps itself and any shell wrapper; a runner's command
    // line always names its own binary, so require it to look like an exec.
    .filter((p) => !/^\s*(ps|grep|wmic)\b/.test(p.command))
    // The process list is a snapshot, and a suite that finished between `ps`
    // and this line would be reported as contention that no longer exists — a
    // warning the operator cannot act on and cannot verify, since the pid is
    // already gone by the time they look. Re-check liveness immediately before
    // reporting. A pid we may not signal is still running, so EPERM is alive.
    .filter((p) => alive(p.pid))
    .map((p) => ({ pid: p.pid, command: p.command.length > 200 ? p.command.slice(0, 197) + '…' : p.command }));
  if (runners.length === 0) return { detected: false, busy: false, runners: [] };
  let cpus;
  try {
    cpus = (sample ?? ((pids) => sampleCpu(pids, opts)))(runners.map((r) => r.pid));
  } catch {
    cpus = new Map();
  }
  const measured = runners.map((r) => ({ ...r, cpu: Number.isFinite(cpus?.get?.(r.pid)) ? cpus.get(r.pid) : null }));
  return { detected: true, busy: contendedBy(measured.map((r) => r.cpu)), runners: measured };
}

/**
 * What would actually change this run. `--serial` is one runner worker and one
 * fault at a time (#270), so advising it to a run that already runs one test
 * process at a time offers a flag that changes nothing; a custom command's concurrency is its own. A
 * fan-out (`--fault-workers` above 1) multiplies whatever each suite costs, so
 * it is the first thing to lower; its timeouts and inconsistent probes are
 * measured again serially before they are reported, which costs time, not
 * honesty (#237).
 */
function contentionAdvice({ serial = true, workers = 1, custom = false, faultWorkers = 1 }) {
  const fanOut = faultWorkers > 1
    ? ` This probe also runs ${faultWorkers} faults at once; lower --fault-workers ${faultWorkers} first — a timeout or inconsistent probe measured under the fan-out is re-measured serially before it is reported, so contention costs time here, not verdicts.`
    : '';
  if (custom) return 'Wait for it to finish; a --runner-cmd manages its own concurrency, so make that command run one test file at a time if it does not already.' + fanOut;
  if (serial || workers <= 1) {
    return (faultWorkers > 1
      ? 'Wait for it to finish, or pass --serial to run one test process at a time.'
      : 'Wait for it to finish: this probe already runs one test process at a time.') + fanOut;
  }
  return `Wait for it to finish, or lower --workers ${workers} (or pass --serial) to run one test process at a time.` + fanOut;
}

/** One line for the operator: what is running, what it costs, and what would help. */
export const contentionWarning = (c, policy = {}) =>
  `${c.runners.length} test runner${c.runners.length === 1 ? ' is' : 's are'} already running (${c.runners.map((r) => `pid ${r.pid}${Number.isFinite(r.cpu) ? ` at ${Math.round(r.cpu)}% of a core` : ''}`).join(', ')}); ` +
  'defenders run N times each here, and a suite that times out under parallel load yields TIMEOUT or FLAKY-DEFENDER — verdicts about the load, not the claim. ' +
  contentionAdvice(policy);

/**
 * The fan-out's own load: n trees times each runner's workers, against the
 * CPUs this process may use. Above that the probe contends with itself, which
 * no process list can show. Returns the warning, or undefined.
 */
export function fanOutWarning({ faultWorkers = 1, workers = 1, serial = workers === 1, cpus }) {
  if (faultWorkers <= 1) return undefined;
  const load = faultWorkers * (serial ? 1 : workers);
  if (!(cpus >= 1) || load <= cpus) return undefined;
  return `--fault-workers ${faultWorkers} × ${serial ? 1 : workers} runner worker${serial || workers === 1 ? '' : 's'} = ${load} concurrent test processes on ${cpus} available CPU${cpus === 1 ? '' : 's'}; the probe will contend with itself. Timeouts and inconsistent probes are re-measured serially before they are reported, which can cost more than the fan-out saves — lower --fault-workers to ${Math.max(1, Math.floor(cpus / (serial ? 1 : workers)))} or fewer.`;
}

/**
 * A `timeout` that happened while other test runners were busy reads as an
 * environment condition, never as a statement about the tests. The verdict
 * stays `timeout`; only its message says so. Count, not names. Runners measured
 * idle (`busy === false`) are not blamed; a result that says nothing is.
 */
export const timeoutContentionNote = (c) => (c?.detected && c.busy !== false
  ? `${c.runners.length} other test runner${c.runners.length === 1 ? ' was' : 's were'} busy on this machine when the run timed out, so this timeout is an environment condition (machine load), not evidence about the tests`
  : '');

/** The one warning line for a run whose teardown could not be confirmed (counts only, never names). */
export const teardownWarning = (t, graceMs) =>
  `a timed-out run's teardown was not confirmed within ${graceMs}ms of its budget: ${[
    t.alive > 0 ? `${t.alive} process${t.alive === 1 ? '' : 'es'} still alive` : '',
    t.unlisted ? 'the process table could not be read' : '',
    t.pipeHeld ? 'its output pipe is held by a process TestGuard could not find' : '',
  ].filter(Boolean).join('; ')}; the run is recorded as ended and as a timeout.`;

/**
 * What a timed-out run says beyond its verdict (#310): one warning line when
 * its teardown is unconfirmed, and the contention note on its message. Never
 * touches the outcome.
 */
export function annotateTimeout(result, { contention, onWarn, graceMs }) {
  if (result.teardown?.unconfirmed) onWarn(teardownWarning(result.teardown, graceMs));
  const note = timeoutContentionNote(contention);
  if (note) result.loadMessage = `${result.loadMessage ?? 'timed out'}; ${note}`;
  return result;
}

/**
 * What a probe calls: `detectContention`, unless `TESTGUARD_CONTENTION=off`
 * skips the look at the process table (nothing detected, nothing sampled, the
 * count never lowered for it). The suite sets it, because a probe it runs sits
 * next to its own test workers and each would wait a sample window for nothing.
 * A probe calls this once at its start and once per run that times out.
 */
export function probeContention(opts = {}, env = process.env) {
  if (env?.TESTGUARD_CONTENTION === 'off') return { detected: false, busy: false, runners: [] };
  return detectContention(opts);
}
