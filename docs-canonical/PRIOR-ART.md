# Prior Art

<!-- docguard:version 1.0.0 -->
<!-- docguard:status approved -->
<!-- docguard:last-reviewed 2026-12-15 -->
<!-- docguard:owner @raccioly -->
<!-- docguard:quality passive-voice off — the subject of this document is what was taken from other people's work. "Diff scoping was taken from Google" is the true sentence; rewriting every one to name us as the actor would put the borrower in the foreground of a document about the lender. -->
<!-- docguard:quality negation-load off — half the value here is what was deliberately NOT taken: not their mutation score, not their equivalence auto-drop, not a model judging a verdict. A record of borrowings that only lists borrowings is the half that misleads. -->

> Canonical. Every mechanism in this tool that came from somewhere else is
> recorded here, with what was taken and what was left. A design that cannot
> say where it came from cannot say what is new about it.

## Why this document exists

TestGuard is not the first tool to break code to test the tests. Mutation
testing dates to the 1970s, and two industrial programmes solved the parts
that make it usable at scale. Several of this tool's design decisions are
theirs. Recording that is not modesty: it is how a reviewer distinguishes a
mechanism with a decade of evidence behind it from one invented here last
week, and it is how a future maintainer knows which numbers are ours and which
are borrowed.

The rule for this file: a borrowed mechanism names its source, states what was
taken, and states what was deliberately **not** taken. A measured number says
who measured it.

## Mutation testing, generally

| Work | Relationship |
|---|---|
| DeMillo, Lipton & Sayward (1978); Hamlet (1977) | The original idea: seed artificial faults, and a test suite that does not detect them is inadequate. |
| Stryker, PIT, mutmut, Cosmic Ray | Mature, well-engineered mutation testing tools. They mutate exhaustively and report a score. TestGuard does neither — see [Deliberate differences](#deliberate-differences). |

## Google — making it affordable

**Petrović, Ivanković, Fraser & Just, _Practical Mutation Testing at Scale: A
view from Google_** (2021) — <https://arxiv.org/abs/2102.11378>
**Petrović & Ivanković, _State of Mutation Testing at Google_** (ICSE-SEIP
2018) — <https://research.google.com/pubs/archive/46584.pdf>
**Petrović, Ivanković, Fraser & Just, _Does mutation testing improve testing
practices?_** (2021) — <https://arxiv.org/abs/2103.07189>

Mutating a two-billion-line repository is infeasible, and their reported
numbers are the reason several of our defaults are what they are.

| Taken | Where it lives here |
|---|---|
| **Diff scoping** — mutate only changed lines, surfaced during code review. | `gate --changed` and `probe --changed`. (`sweep`, which proposed only for changed files, was removed in 0.27.0.) |
| **A hard cap on what is surfaced** — at most 7 × the number of files in the change, because past that the reader stops reading. | History. `sweep` applied this cap (`capFor()`, with the remainder reported as `deferred`). It was removed in 0.27.0. `scaffold` now proposes for one file at a time, and a human keeps or drops each proposal. |
| **Productivity-ordered selection** — order candidates by how often that operator produced a useful mutant in similar context. Developer feedback over six years took their productive rate from **15% to 89%**. | History. `sweep` ordered its proposals this way (`MEASURED_PRODUCTIVITY` and `scoreOf()`, measured on 56 probed faults from a real AI-authored codebase and shrunk toward a neutral prior). It was removed in 0.27.0. No ordering by learned productivity ships now. |
| **Arid-node suppression** — do not mutate code nobody would write a test for (logging, timeouts, config flags). | **Measured, not built.** On 2026-09-22 every fault the producers proposed on two of the maintainer's repositories (`sweep --changed` and `sweep --save-paths`, both removed in 0.27.0; cap 30, 510 + 581 proposals on a Next.js app and 600 on a Python CLI) was classified by hand against Google's five categories — logging, time/sleep/deadline, config flag, memoisation, monitoring counter. They account for **2 of 510, 0 of 581 and about 4 of 600** proposals: under 1% everywhere, against the ~10% that would have justified a suppressor. The reason is structural: the producers are already shape-targeted (a guard, a payload field, a security literal), so they rarely land on a log line in the first place. What the same measurement found instead is recorded under *Known gaps*. |
| **Fault coupling as the justification** — their 2021 study found reported mutants are coupled to real faults: bugs they analysed would have been caught had a mutant been surfaced. | The premise behind the calibration format (`spec/schemas/calibration.schema.json`, with its Wilson validator), which measures fault classes against real fix commits rather than assuming the coupling. The `replay` command that produced such a calibration was removed in 0.27.0. The schema and the validator stay in the spec. |

**Not taken.** Their mutation score, their exhaustive per-line generation, and
their AST-based arid heuristics (ours is a different scale and a different
language surface). Their selection learns from explicit developer feedback.
Release 0.13.0 learned from the project's own probed verdicts instead (a
Beta-Binomial posterior mean, which is strictly proper; see the Laya
section). 0.27.0 removed that selection with `sweep`. `scaffold` is
deterministic and learns nothing.

## Meta — making it specific

**Foster, Alshahwan, Gula, Harman, Mao, Payne, Rogers, Sengupta et al.,
_Mutation-Guided LLM-based Test Generation at Meta_** (FSE 2025) —
<https://arxiv.org/abs/2501.12862>
**Beller, Wong, Bader, Scott, Machalica, Chandra & Meijer, _What It Would Take
to Use Mutation Testing in Industry — A Study at Facebook_** (ICSE-SEIP 2021)
— <https://arxiv.org/abs/2010.13464>
**Alshahwan et al., _Automated Unit Test Improvement using LLMs at Meta_**
(FSE 2024) — <https://arxiv.org/abs/2402.09171>

ACH inverts the generator: rather than mutating everything, an engineer writes
an **area of concern** in plain text, a model drafts faults specific to that
concern, and every step is gated by execution.

| Taken | Where it lives here |
|---|---|
| **The concern as the unit a human writes.** One plain-text sentence generates faults across a whole surface. | History. `testguard.concerns.json` and `sweep --concern` (v0.13.0) took it WITHOUT the generator: a concern's core is a named scope plus a producer selection, which the mechanical producers already satisfied. On a real application a five-line concern found an admin route whose owner/manager check can be forced to `false` with no test failing. 0.27.0 removed `concerns` and `sweep`. Today a human writes the claim in `testguard.claims.json`; `gate` names the files that carry none, and `scaffold` proposes faults per file. |
| **An execution gate between every model step and the record.** A drafted fault must build, must survive the existing suite, and must not be equivalent before a test is generated for it; the generated test must build, pass on the original N times, and kill the fault. | The rule that nothing a model proposes enters `testguard.claims.json` without passing `probe` and a human keep — already how `scaffold` drafts work. |
| **Show the reviewer the fault as proof.** The engineer sees the concrete fault the test catches, so the model's output is independently checkable rather than self-referential. | Every finding names its fault, its anchor and its reproducer; `admit` reports which fault a candidate test kills. |
| **Learned, realistic faults rather than syntactic ones** (Beller 2021: operators learned from a corpus of real Java errors and from changes that caused operational anomalies; **>50% of 15,000 generated mutants survived** their suite). | The premise behind the fault-class calibration format (the `replay` command that produced one was removed in 0.27.0), and behind the planned intent-based producer. Our built-in producers remain deterministic and line-oriented. |

**Not taken.** Their LLM equivalence detector (0.79/0.47 precision/recall,
0.95/0.96 after preprocessing) — we report suspicion to a human instead of
auto-dropping. Their acceptance-rate metric (73%) is theirs, not a number we
have reproduced.

## Why no model decides a verdict

**SpecBench** — <https://arxiv.org/abs/2605.21384> — measured that coding
agents saturate the tests they can see, with the gap to held-out tests growing
about 28 points per tenfold increase in code size. That is the failure this
tool exists to detect, and it is also the reason a model is not allowed to
judge here.

We tested the alternative rather than asserting it. A calibrated commercial
decision model (TypeSafe Jev) was shadow-evaluated against real probed
verdicts:

| Dataset | AUC | Survivors misread as caught |
|---|---|---|
| Hand-built known-answer fixtures | 0.896 | 0 of 9 |
| A real AI-authored codebase, 53 probed faults | **0.813** | **9 of 16** |

Two conclusions, both recorded because both cost real time to learn:

1. **The errors ran in the forbidden direction** — confidently reporting that a
   test would catch a fault that in fact survived. That is precisely the
   optimistic bias this tool exists to remove.
2. **A synthetic fixture flatters any judge.** The fixture number was ~0.08 AUC
   higher and showed a zero-false-positive property that does not exist on real
   code, because a fixture's blind spots were authored to be legible. Any future
   evaluation of a heuristic or model must use `scaffold` → `probe` on a real
   repository.

Supporting calibration evidence, independently measured:
<https://github.com/scienthoon/jev-ood-calibration> — out of distribution,
boolean questions were *under*-confident (refit temperature 0.66, the safe
direction) while choice (T=3.29) and ordinal score (T=3.40, 44.7% accurate at a
mean stated probability of 0.74) were badly over-confident.

## Laya — calibration as a training objective

**Laya** (Convai Innovations, Apache-2.0) — <https://github.com/NandhaKishorM/laya>

The model is not used here. Three of its design principles are.

| Taken | Where it applies |
|---|---|
| **Strictly proper scoring rules as the objective.** Their stated rationale: naive optimization maximizes accuracy by destroying calibration, producing a confidently wrong model. A strictly proper scoring rule is maximised only by honest probabilities. | History: a binding constraint on the ranker feedback loop (`src/supply/feedback.mjs`), removed in 0.27.0 with `sweep`. It stays as the rule for any future learned ranking: optimize Brier or log score, never accuracy or F1. |
| **A separate act/escalate channel**, distinct from the answer's own confidence. | Already the architecture of `classify()`: `killed`/`survived` and `unverifiable`/`nocover`/`flaky-defender` are different kinds of answer, not confident and unconfident versions of one. Recorded here so it is defended rather than collapsed. |
| **Out-of-distribution is invisible to confidence** — their English checkpoint scored 0.000 accuracy at 95.2% confidence on Khmer. Detection must be structural and must precede inference. | Why `scaffold` returns nothing rather than guessing. (`sweep`, removed in 0.27.0, reported `skipped: no line in this file matches a fault producer` instead of an empty result.) |

## Deliberate differences

What none of the prior art does, and what this tool is for: **binding every
fault to a stated promise**. Classic mutation testing asks "how good are my
tests?" and answers with a number. Google's programme asks the same question,
affordably, per change. Meta's ACH asks it per concern. TestGuard asks "is
*this specific promise* defended?" and answers with a finding that names the
promise, the fault, the defenders and the reproducer.

A score compresses everything into one number that cannot say which promise is
at risk. A claim-bound finding keeps the finding attributable. That is the
difference between a metric and an audit.

## Known gaps in what we borrowed

Recorded so they are not mistaken for decisions.

- **No feedback loop ships.** Google's gain came from "Please fix" / "Not
  useful" feedback on surfaced mutants. Release 0.13.0 read survival per fault
  class from the project's own evidence instead. That loop lived in `sweep`
  and was removed in 0.27.0. A keep/drop record would be the signal a new
  loop needs, because survival alone cannot tell a survivor the developer
  *acted on* from one they ignored.
- **Concerns are gone, and none had a model-backed producer.** The unit
  shipped in 0.13.0 and was removed in 0.27.0. The ACH generator that drafts
  intent-level faults for a concern never shipped. It is the one piece of the
  rung that would touch the network.
- **No arid-node heuristic, and the measurement says none is needed for
  Google's categories** (under 1% of proposals; see the Google table). Two
  different things ARE material, measured on the same runs:
  - **Presentational JSX.** On a 14-file UI diff, 150 of 510 proposals (29%)
    were `element-removed` on an icon (`<X />`, `<ChevronLeft />`) or a static
    wrapper (`<div>`, `<span>`, `<p>` with no expression and no handler). The
    ranker spent 29 of 30 probe slots on that class and 7 of the 10 survivors
    were of this shape — findings nobody will write a test for, which is
    Google's definition of arid, in a syntax Google never mutated. Because the
    ordering learns from survival, these survivors also teach it to rank the
    class higher. `sweep` set that shape aside with `presentational()`, counted and reported rather than dropped. 0.27.0 removed `sweep`, so `scaffold` proposes these `element-removed` faults again and a human keeps or drops them.
  - **Python continuation lines.** 81 of 600 proposals on a Python CLI
    (13.5%) did not compile, 77 of them a `statement-deleted` on a line that
    sits inside a bracket opened on an earlier line. `isIncomplete()` in
    `src/scaffold/producers.python.mjs` checked only whether the line itself
    leaves a bracket open. Measured with the tokenizer's exact depth, a
    running-depth guard on that class catches 74 of the 77 and drops no
    valid proposal. Not arid — a producer that spends probe runs saying
    nothing — but found by the same pass. `depthBefore()` in the same file
    now applies that guard; a re-measurement found 7 of 526 proposals (1.3%)
    still failing to compile.
- **The persistence signal reached the evidence on 2026-09-22**
  (`persistence-payload-unasserted` in `evidence.defenders.signals`, a closed
  enum in the shared claimspec contract). TestGuard 0.27.0 no longer emits it;
  the enum still accepts it, so 0.26.x evidence validates. No tool outside
  this repository validated claimspec evidence at the time; DocGuard's
  adoption (docguard#420) was notified rather than broken. Listed here because the enum is shared:
  the next addition needs the same notice.
