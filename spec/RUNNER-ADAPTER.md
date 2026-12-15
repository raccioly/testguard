# Runner adapter contract

A runner adapter is the module that lets the probe engine run one test runner.
The engine does not depend on a language. A fault is a find-and-replace on a
file, and a verdict is "did these tests fail". Everything that is specific to
a stack lives in an adapter: how to see if the runner is there, which test
files exist, how to run a set of them under a time limit, and how to read what
came back.

This page is the published contract. It was written from the adapters in
`src/probe/runners/` (`vitest`, `jest`, `playwright`, `python`, `node-test`).
A stack with no built-in adapter runs through `--runner-cmd`, and a stack that
writes JUnit XML adds `--report-format junit`
(see [JUnit XML through `--runner-cmd`](#junit-xml-through---runner-cmd)).
A conformance test holds every one of them to it:
[`conformance/runner-adapter.test.mjs`](conformance/runner-adapter.test.mjs)
runs the structural check in [`lib/runner-adapter.mjs`](lib/runner-adapter.mjs).
A new runner is a reviewed module that passes this check, not a fork.

The key words MUST, SHOULD and MAY are used as in RFC 2119.

## The module

An adapter is an ES module. Its named exports are the contract. A module MAY
export more (helpers, `argvFor`, discovery parsers); the engine reads only the
names below.

| Export | Required | Type | Purpose |
|---|---|---|---|
| `name` | yes | string | The runner's identity in the evidence (`run.runner.name`). |
| `check` | yes | function | Is the runner usable in this project, and which version? |
| `run` | yes | function | Run a set of test files under a time limit and report the result. |
| `tests` | unless `discoverTests` is present | function | The test files the runner would collect, as a list. |
| `discoverTests` | unless `tests` is present | function | The same, asked of the runner itself, as a hashed manifest. |
| `testGlobs` | no | string[] | The conventional test file names of this runner. |
| `owns` | no | function | Does this runner own this file whatever the project runner is? |
| `fatalEdit` | no | function | The text that makes a file of this language fail to load. |
| `parseReport` | no | function | The pure function that turns the runner's report into a run result. |
| `sharedExternalState` | no | boolean | `true`: the runner uses one org, server or database for every run. |
| `extensions` | no | string[] | The source extensions this adapter makes probeable. |

The structural check also requires `name` to be a lowercase identifier
(`^[a-z][a-z0-9-]*$`), and `owns` to be paired with `tests`.

### `name`

A lowercase identifier. It is what the evidence records as the runner, and
verdict reuse requires the same name. When one adapter has several engines
(`python` runs `pytest` or `unittest`), the adapter reports the engine in
`check` and the evidence records the engine that ran, never the module name.

A `--runner-cmd` run records `custom-command`, never an adapter name: under a
command template the adapter only reads the report.

### `check({ projectDir, sourceDir, python, budgetMs, budgetFor })`

Called when the runner is selected (`--runner <name>`, or `auto`), and for
every owning adapter (see `owns`) before its first file runs. It MUST NOT
start a test run. It returns a promise of one of:

- `{ ok: true, version, source?, engine? }`. `version` is required and
  non-empty: it is bound into the test universe hash. `source` is `project`
  (a package resolved from the project), `path` (an executable found on
  `PATH`) or `builtin`. `engine` names the engine that will run when the
  module has more than one.
- `{ ok: false, message }`. `message` says what is missing and the command
  that fixes it. The engine puts it in the refusal, so write it for a person.

`budgetMs` is the time the check may take. An adapter that starts a process to
answer MUST end it at that limit.

### `tests(projectDir)` and `discoverTests({ projectDir, version, timeoutMs, maxOutputBytes })`

An adapter MUST provide at least one of them. They answer the question that
escalation, `nocover` and the negative control depend on: which test files does
this runner collect?

- `tests(projectDir)` returns an array of project-relative paths with forward
  slashes, or an empty array. It is synchronous and reads the file system. It
  is the simple form, and it is the one the Python adapter uses.
- `discoverTests(...)` asks the runner itself, without executing a test, and
  returns a manifest made by `createDiscoveryManifest` in
  `src/probe/runners/discovery.mjs`:
  `{ schemaVersion: 1, runner: { name, version }, source, files, configFiles,
  projects?, testUniverseHash }`. `files` are sorted and de-duplicated.
  `configFiles` lists every configuration file the answer depends on, each as
  `{ path, sha256 }`, so that the universe cannot be reused across a
  configuration edit. The adapter MUST read the configuration hashes before
  and after listing and throw `DiscoveryError` when they differ. When present,
  `discoverTests` wins over `tests`.

The universe MUST be the runner's own view. A runner that resolves but lists
no test file is not selected under `auto`, and is refused when named: zero
observations are not evidence.

### `testGlobs`

The glob patterns of the runner's conventional test file names. The adapter's
own `tests` uses them. The engine does not read them.

### `owns(projectDir, file)`

Synchronous, returns a boolean. A runner that owns files rather than projects
(Playwright: a file under its `testDir`; Python: a `.py` file) answers `true`
for them, and the engine runs those defenders under it whatever the project
runner is. That is what lets one claims file mix Vitest and Python defenders.
An adapter that exports `owns` MUST export `tests` too: the engine uses it to
list the owned files.

The set of owning adapters is fixed in the engine (`OWNED_RUNNERS` in
`src/probe/runners/index.mjs`). A new owning adapter is added there.

### `run(options)`

Runs `options.files` and returns a promise of a run result. This is where the
guarantees of the engine are kept, so the rules are strict.

`options` the engine passes:

| Field | Meaning |
|---|---|
| `projectDir` | The tree to run in. Under `worktree` mode it is a scratch copy of the project. Run in this directory and no other. |
| `sourceDir` | The original project directory. Use it to resolve what a scratch copy lacks (an interpreter, an installed package). Never run tests in it. |
| `files` | The test files to run: project-relative paths from the adapter's own universe. |
| `budgetMs` | A hard wall-clock limit for this run. |
| `serial`, `workers` | The worker ceiling the user chose. `serial` means one test file at a time. |
| `python` | The interpreter the user named (`--python`). Only the Python adapter reads it. |
| `targets` | The files the fault changed. An adapter that can tell which file the runtime loaded MAY report it in `provenance`. |
| `projects` | Project membership per file, from the discovery manifest, for a runner that has projects. |
| `commandTemplate`, `reportFormat` | Set only for `--runner-cmd`. See below. |
| `bail` | `true` only on a probe run (fault applied) that may stop at its first failing test. Optional capability: see "Stopping at the first failing test" below. |
| `warm` | Set only when `--warm-runner` applies and the engine allows this run to be served by a long-lived process: `{ session, target? }`. Optional capability: see "Serving runs from a long-lived process" below. |

The result is `{ run, timeouts, loadMessage?, failedTests, provenance?, teardown? }`:

- `run` is `{ outcome, tests: { total, passed, failed }, assertionFailures,
  exceptionFailures, kindNotReported?, durationMs, bailed? }`. `outcome` is `pass`,
  `fail`, `error` or `timeout`.
- `timeouts` counts the tests or runs that timed out.
- `loadMessage` is present and non-empty whenever `outcome` is `error`: the
  runner's own words when it gave any, else a fixed sentence.
- `failedTests` are stable ids of the failed tests.

The rules:

1. **A time limit that holds.** `budgetMs` is the limit of the whole process
   tree, not of the test body. A synchronous infinite loop ignores the
   runner's own timeout. The adapter MUST end the tree and report `timeout`.
   `runProcess` in `src/probe/runners/shared.mjs` does this and every built-in
   adapter uses it. An adapter MUST NOT leave a process behind.
2. **Never optimistic.** A run that cannot be read is `error` with a message,
   never `pass`. No report, an unreadable report, a report of a shape the
   adapter does not know, and zero tests collected are all `error`. A test
   that was skipped is neither passed nor failed.
3. **A kill is a failed test that is neither a timeout nor a load failure.**
   Only such a failure counts in `assertionFailures` or `exceptionFailures`. A
   suite that does not load, and a test that times out, are never evidence
   that a suite defends a claim.
4. **Assertion or exception is read from structured identity.** An assertion
   is what the runner says it is: an error class, a code, an operator, a
   matcher result. It is never read from message wording. When the runner
   reports nothing to read, the failure is an exception, and `kindNotReported`
   counts it. Unknown means exception.
5. **No state between runs.** Two runs of the same files in the same tree MUST
   not differ because of the first. Anything the adapter writes goes under
   the scratch directory (`scratchRoot()` in `src/scratch-dir.mjs`).

The built-in adapters reach rules 1 to 4 by calling `runProcess` with the
runner's argument vector and its report parser. A new adapter SHOULD do the
same.

**Custom commands.** With `--runner-cmd`, the engine passes `commandTemplate`
(and `reportFormat`) in `options`, and `runProcess` expands `{files}` and
`{out}` and reads the report. An adapter that spreads `options` into
`runProcess` supports this with no further code. `reportFormat` is `jest`
(the jest-compatible JSON report, the default) or `junit` (JUnit XML, one
file or a directory of them at `{out}`, read by `src/probe/runners/junit.mjs`).

**Stopping at the first failing test** (optional, #259). The engine sets
`bail: true` only on a probe run, and only when the user did not pass
`--no-bail` and there is no `--runner-cmd`. Baseline runs, the negative
control and escalation runs never get it. An
adapter MAY ignore it: then the run is a full run, as before. An adapter that
uses it:

- MUST stop only at a test that failed (a kill-eligible failure), never at an
  unexpected success or a skipped test.
- MUST set `run.bailed: true` on the result (`markBailed` in
  `src/probe/runners/shared.mjs`) whatever the run ended as, because its
  `failedTests` and `tests` cover only what ran before the stop.
- MUST NOT read a test file the stop prevented from running as a file that
  failed to load. If the runner cannot tell the two apart, the adapter MUST
  NOT stop early (vitest before 3 does not stop for this reason).
- MUST NOT stop early when the stop can turn another test into a timeout
  (Playwright with more than one worker does not stop for this reason).

The built-in adapters that stop: vitest 3 and later (`--bail=1`), jest
(`--bail`, with an injected reporter that writes the report), pytest and
unittest (the TestGuard plugin and runner, on `TESTGUARD_BAIL=1`), and
Playwright with one worker (`--max-failures=1`). node:test and a
`--runner-cmd` command run every test. GATE-SEMANTICS.md, "Probe runs stop at the first
failing test", says why the verdicts do not change.

**Serving runs from a long-lived process** (optional, #260). The engine sets
`warm` on `options` for a run that may be served by one process kept alive
between runs: `{ session, target? }`. `session` is the tree's warm session (an
object with `run(request)` and `dispose()`); `target` is `{ file, sha256 }`,
the fault target and the content the engine wrote. An adapter MAY ignore it:
then the run is a fresh process, as before. The only built-in adapter that
uses it is vitest 3 and later. An adapter that uses it:

- MUST return the same result a fresh run returns, from the same report
  parser, and set `warm: true` on the result when the run was served by the
  session.
- MUST NOT use a run it cannot vouch for: a stale module it cannot rule out, a
  timeout, a load error, an unreadable report, a session that died. It returns
  `{ warmFailed: <reason> }` and no run, and the engine repeats the run in a
  fresh process with a budget of its own (`warmGated: true` says the reason is
  a rule and not a failure, so that it is not counted).
- MUST enforce the run budget on the session itself. A session stuck in a
  synchronous loop cannot answer, so the budget is a hard limit enforced by the
  caller, which ends the session's whole process tree.
- MUST end the session's process tree on `dispose()`, and the engine calls it
  before it removes the tree.

GATE-SEMANTICS.md, "A warm vitest runner", says how this is kept sound.

### `fatalEdit()`

Returns the text that replaces a whole source file so that the language's
parser or loader refuses it: for JavaScript `/* ... */ (`, for Python
`# ... (`. For a language where those do not fail (XML), return text that does
(a lone `<`). The engine uses it for the negative control: it breaks the file,
runs the defenders, and a defender that stays green never executed the file,
so a `survived` verdict about it is not allowed to stand.

Optional. An adapter without it gets no negative control and its verdicts are
unchanged. The function MUST return a non-empty string, MUST NOT throw, and
MUST NOT depend on the file.

### `parseReport(report, durationMs, kinds?)`

Optional, pure. Turns the runner's report (already parsed from JSON or XML)
into the `{ run, timeouts, loadMessage, failedTests }` above. It exists so
that the parser can be tested on a report file with no process. The engine
calls it only through `run`.

### `sharedExternalState`

`true` when every run of this runner uses one external resource that two runs
cannot share: a Salesforce org that tests deploy into, a Mule runtime, a
database, a server on a fixed port. The default is `false`.

When any runner of a probe (the project runner or an owning one) declares it,
the engine probes one fault at a time in one scratch tree, whatever
`--fault-workers`, `TESTGUARD_FAULT_WORKERS`, `faultWorkers` in
`testguard.config.json` or `auto` asked for. It says so on stderr when that
changed the width. The evidence records no `run.faultWorkers`, and
`run.faultWorkersSource` is `runner` (see [Fault fan-out](GATE-SEMANTICS.md#fault-fan-out)).
Only the literal `true` has an effect.

The adapter is still responsible for one run at a time within itself: the
engine runs defender sets of one fault one after another, but a runner that
takes `workers` MUST NOT use them against the shared resource.

### `extensions`

The source extensions this adapter makes probeable, each lowercase with its
leading dot: `['.java']`, `['.cls', '.trigger']`. An empty list is invalid;
omit the export instead.

The gate and `status` run with no runner selected, so they read a fixed table
in `src/gate/languages.mjs`, in two parts:

- `SOURCE_EXT`: source that is probeable in every project (JavaScript,
  TypeScript, Python).
- `KNOWN_SOURCE`: languages TestGuard recognizes without a built-in runner
  adapter.

`sourceClassifier()` answers `probeable(file)` and `unsupported(file)` from
those tables, and it is the only reader the gate, `status` and `probe --changed`
use. **When an adapter that declares extensions ships, its language moves out of
`KNOWN_SOURCE` into `SOURCE_EXT`.** The conformance test holds both: an adapter
extension is in `SOURCE_EXT`, and no `KNOWN_SOURCE` language is declared by any
adapter. The built-in adapters declare theirs (`.js .mjs .cjs .ts .mts .cts
.jsx .tsx` for the JavaScript adapters, `.py` for Python).

## Registering an adapter

An adapter is available to the engine when it is listed in these places:

1. `RUNNERS` and `RUNNER_NAMES` in `src/probe/runners/index.mjs`.
2. The `runner` enum in [`schemas/config.schema.json`](schemas/config.schema.json).
3. The `--runner` help text, `docs/reference/languages-and-runners.md` and
   `docs/reference/cli.md`; the `runner` inputs of `action.yml` and
   `packaging/gitlab/testguard.gitlab-ci.yml`.
4. `OWNED_RUNNERS` in the same file, only when the adapter owns files.
5. The language table in `src/gate/languages.mjs`, when it declares
   `extensions` (see above).

## JUnit XML through `--runner-cmd`

TestGuard 0.27.0 removed the built-in `maven`, `gradle` and `karma` adapters.
`--runner maven`, `--runner gradle` and `--runner karma` exit 3 and name the
replacement. A stack that writes JUnit XML (Maven Surefire and Failsafe,
Gradle, `karma-junit-reporter`, `pytest --junitxml`,
`sf apex run test --result-format junit`) runs through `--runner-cmd` with
`--report-format junit`. The command writes its report to `{out}`, one file or
a directory of files, and
[`src/probe/runners/junit.mjs`](../src/probe/runners/junit.mjs) reads it. Every
rule about a kill above applies to it unchanged. The command owns how it
selects tests from `{files}`, so a command that ignores `{files}` runs the
whole suite for every fault.

## Evidence

An adapter adds nothing to the evidence format. The runner is recorded as
`{ name, version, source }` from `check`, and verdict reuse requires the same
three. The one field an adapter's declaration changes is
`run.faultWorkersSource: "runner"`.

## What this contract does not cover

- How a test is selected inside a file. The unit is the test file.
- Parallelism between test files inside one run. The adapter and the runner
  decide it, within `workers`.
- Coverage. TestGuard measures whether a fault is caught, not which lines run.

## Conformance

```bash
npx vitest run spec/conformance/runner-adapter.test.mjs
```

`checkRunnerAdapter(adapter)` in [`lib/runner-adapter.mjs`](lib/runner-adapter.mjs)
returns the violations of one module as `{ path, message }`. The test loads
every adapter in `RUNNERS`, expects none, and includes invalid modules to show
that the check can fail. The check is structural: it starts no process. Whether
`run` honors rules 1 to 5 above is the adapter's own test, and a new adapter
MUST have one that proves a hang ends at `budgetMs` and a missing report is
`error`.
