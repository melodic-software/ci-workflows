# PR Status and Required-Checks Actions

Composite actions that enforce the single `CI Status` required-check contract and aggregate parallel check lanes. Back to [ci-workflows README](../../README.md#actions). Each input's meaning and default is documented inline in the action's `inputs:` block.

## Actions

### `pr-require-checks/aggregate-results`

aggregates a caller-built `needs.*.result` string
into the single required gate check: `success` passes, anything else fails
naming the offending result. `treat-skipped-as` is the caller's policy for
`skipped` — `pass` (default) or `fail` for repos where a skipped lane means one
that should have run did not, such as a runner selector falling back. An
unrecognized policy value fails rather than defaulting. Empty input fails
closed. GitHub offers no "all other jobs" selector, so the `needs` list and the
matching results string stay caller-owned. `results` carries results, not lane
names, so the recorded status description names the failing lane by its
position in that list.

It also carries the verdict forward across contract-only pull-request events.
With `contract-only` false (the default expression's value on any event that is
not a same-repository label flip or a base-preserving `edited`) it aggregates as
above and then records the verdict as a commit status on `sha` under
`status-context` (default `ci-lanes`). With `contract-only` true it skips
aggregation — the lanes are `skipped` by construction — and passes only when the
combined status for that context on that SHA is `success`. Both inputs default
to the expressions the caller's lane gates use, so a caller passes neither;
`contract-only` must stay identical to the caller's job gate or the two
disagree about whether the lanes ran — a drifted copy would gate the lanes off
while the composite aggregates their all-`skipped` results into a `success`
for a run in which nothing executed, so `ci-fanout-consolidation.test.cjs`
compares the two texts and fails on any difference. The carried verdict is
read from the per-context status LIST, not the combined endpoint, and only an
entry written by `github-actions[bot]` counts: any collaborator with write can
`POST` a commit status, and the combined endpoint exposes no author, so a
forged `ci-lanes=success` plus a label flip would otherwise turn the sole
required check green over failing lanes. **The status write is load-bearing, not
best-effort**: a write still refused after three sends fails the run naming
the missing permission, because the carry-forward branch reads nothing else and
a silently missing status turns every later contract-only run red with no way
to tell a refused write from a failing lane. **The calling job therefore needs
`statuses: write`** (plus `pull-requests: write` when it also runs
`check-contract`). The exception is `same-repo` false, a fork pull request: its
token is read-only on `pull_request` whatever `permissions:` requests, so the
run reports the lanes verdict, prints a `::notice::`, and records nothing —
and, because the contract-only predicate is false for every fork event, a fork
runs the full workflow each time and never needs a carried verdict. A commit
status, not the `ci-status` check-run list, is the carried signal on purpose: a
check run cannot say which event produced it, so a chain of contract-only runs
could otherwise self-certify.

**The bounded carry-forward wait** (`carry-forward-wait-seconds`, default
`240`, `0` disables) closes a race: the branched concurrency group below lets
a contract-only run start while the full run it reads is still running, before
that run writes the `ci-lanes` status. Carry-forward mode therefore polls.

It reads the current run
(`GET /repos/{owner}/{repo}/actions/runs/{run_id}`) for its workflow, then
on each poll does two calls in a fixed order. The polls start 15 seconds
apart and back off, as every wait in this action does: each interval doubles
up to 40 seconds, gains a jitter of up to a quarter of it taken from the run
id, and is cut short at the ceiling. First
`GET /repos/{owner}/{repo}/actions/workflows/{workflow_id}/runs?head_sha={sha}`
for the runs of this workflow on the same commit that are `queued`,
`in_progress`, `waiting`, `pending` or `requested`, excluding this run. Then
the `status-context` list, read as above: newest entry by
`github-actions[bot]`.

A `success` on that read is a settled verdict, so the poll stops and the
verdict applies. A `failure` or `error` is settled too, unless the full run
that wrote it is being re-run: then the poll waits on that one run (see
below). Otherwise, if the first call found nothing in flight the poll stops
too, because nothing that could still write a verdict exists and an absent
status fails as it always has. If something is in flight, it sleeps and polls
again. Five properties are load-bearing:

- **Any in-flight sibling is waited on, at any run id.** Waiting only on lower
  run ids would assume a full run always outranks the contract-only run beside
  it. A pull request opened with labels already applied (Dependabot, an app that
  labels on open) creates the `opened` full run and the `labeled` contract-only
  run together, and nothing decides which draws the lower id; a contract-only run
  that drew it would have an empty wait set, read a status its sibling has not
  written yet, and fail instantly.
- **Reading the settled status each poll is what prevents a mutual wait.**
  Waiting on every sibling gives up any ordering that would guarantee one run of
  a pair waits on nothing. Two contract-only runs on one SHA wait on each
  other until the full run writes its verdict, which releases both. With no
  full run in flight to write one, they run to the ceiling and both fail
  closed.
- **Only the writer's re-run holds a failure open.** After a full run fails
  and is re-run, a contract-only run that reads the old `failure` waits for
  the re-run instead of going red at once. The re-run is recognized as the
  run the status's `target_url` names, in flight with a `run_started_at`
  later than the status's `created_at`. Only a full run writes the status, so
  a contract-only sibling is never that run, and two contract-only runs on a
  failed SHA still stop at once. A `run_attempt > 1` test would also match a
  re-run contract-only run and bring the mutual wait back. The start-time
  test keeps the writer's own first attempt, which writes the status a moment
  before it completes, out of the wait. A re-run of a different full run on
  the same SHA does not hold the failure open; the contract-only run fails at once.
  A writer re-run slower than the ceiling runs to it and fails
  closed.
- **Listing before reading, within a poll.** A sibling writes the status and
  flips to `completed` moments later. Reading first would let that completion
  land between the two calls and report both no status and nothing in flight,
  failing a SHA that does carry a verdict.
- **The wait never turns a verdict green.** Reaching the ceiling prints
  `::error::no successful <context> status on <sha>; <remedy>`, extended
  with how long it waited and on which run ids, and exits 1. There is no
  pass-on-timeout path. The ceiling counts elapsed wall-clock time from
  before the own-job lookup, API calls included, so it overruns by at most the few
  seconds one poll's calls take.

Every carry-forward red names the remedy for the state it read. `pending`
names the full run in flight, whose own `ci-status` check run supersedes the
red one, so nothing needs re-running unless that run was cancelled. A
`failure` or `error` names the run that recorded it: fix the lane, or re-run
that run's failed jobs. An absent status says a full run in flight will
supersede the red one and to re-run the full workflow only when none is. The
closing sentence says who replaces the red once the lanes pass: with
`rerun-contract-only-siblings` on, the full run re-runs it (the same step runs
in both modes, so the contract-only run knows); otherwise `Once <context> on
<sha> is success, re-run this run instead.`, which replaces its check run
where a new commit would re-run every lane.

**Carrying a `success` forward needs `actions: read`, whatever the wait.** The
run its `target_url` names must be read back and be a full run of this same
workflow on this SHA, judged by its jobs: a contract-only run's aggregate step
also succeeds when it carries, so it vouches for nothing. Every completed full
run on the SHA whose latest attempt started at or after the writer's is read
back too, and one whose aggregate step completed with anything but `success`
(a run that concluded `cancelled` included) discards the carried `success`; a
run whose aggregate step was skipped or is absent is ignored. An unreadable
writer, including one Actions retention has deleted, fails the run. Under an explicit `permissions:`
block the default for every scope is none, so the Actions calls 403 without
it. In the wait, a 403 prints a `::warning::` naming the missing scope and then
degrades to a single status read: loud, and never a pass on an absent or
unverified status. Any other read failure warns the same way.

**The trade this makes.** Ending the wait on a settled `success` is what
releases the mutual wait on a green SHA, so the wait does not guard against
carrying an older `success` forward while a re-run of the same SHA is in flight
to overwrite it. That case arises only when a full run has already written a
verdict for this exact SHA and another full run is in flight on it again, and
guarding it would cost a false red on every same-second sibling. The defenses against a forged status
(context, creator login, `Bot` type, newest id) are untouched.

The 15-second poll interval is deliberately not a caller input: the only knob a
consumer should have to reason about is the ceiling.

**Recommended: no contract-only run waits for another.** Three opt-in
settings together remove the wait on anything but a full run in flight. The
one wait left is the full run's, bounded by `rerun-wait-seconds`, and only
while a contract-only sibling is in flight (see
`rerun-contract-only-siblings` below). Add `yield-wait-seconds` to hold
instead of going red, at the cost of a runner for the hold:

- `yield-to-full-run: 'true'` and `timeout-minutes: 7` on the `ci-status`
  job, plus `yield-wait-seconds` on `timeout-minutes` if it holds. A contract-only run lists this workflow's in-flight runs on the head
  SHA, then reads the status, and with no hold finishes in seconds. A full run
  in flight supersedes it: it fails with `superseded by full run <url>`,
  because that run's own `ci-status` check run is newer and decides the merge
  gate. With `yield-wait-seconds` above `0` it holds instead, up to that many
  seconds, with its check run in progress: no conclusion, so no red. Once the
  superseding runs complete or the status changes, it passes only on a
  `success` created at or after their latest start, so a full run cancelled
  during the hold fails it, and at the ceiling it fails as above. With nothing in flight it is green on a
  recorded `success` and red otherwise. An in-flight sibling whose latest attempt skipped every job but
  one, and that one has this run's gate name, is contract-only and ignored,
  and so is a re-run attempt whose first attempt had that shape (a re-run
  keeps its event, and the full run's own re-runs of failed contract-only
  runs are such attempts); a full run whose lanes skipped before its gate
  job exists is not. Any
  other sibling, including one whose
  jobs are not listed yet or cannot be read, counts as a full run, so a
  misread goes red, never green. The writer of a `success` already on the SHA
  is ignored while the attempt that wrote it finishes, which is what lets the
  re-run it starts pass. One state waits: when the newest status is a
  `success` written by the current attempt of the one full run in flight,
  and that run's aggregate step is still running (re-running failed
  siblings, after its last listing of them), the run re-lists and re-reads
  from 5 seconds apart, backing off, for up to 30 until that step finishes.
  It then carries the
  `success` once the step reads back `success`, so a contract-only run that
  starts after the full run's sibling scan goes green instead of red with
  nothing left to re-run it. A running step cannot prove it wrote the
  status, so the run never carries it sooner. At 30 seconds it fails
  superseded; a full run still waiting on it re-runs it once it completes.
  It overrides `carry-forward-wait-seconds`, needs
  `actions: read`, and fails the run when the listing fails three times.
  This run's own gate job, whose name a contract-only sibling must match and
  whose step names the writer step to verify, is the job `job.check_run_id`
  names, read directly and required to belong to this run (not to be in
  progress: the jobs API can list a running re-run attempt's job as queued). Where
  `job.check_run_id` is empty (GHES, or a runner before v2.324.0) it is the
  one in-progress job of this run on this runner (`RUNNER_NAME`), and a
  runner name shared by two such jobs fails closed. Either way a sibling job
  of this run still queued, or an extra job that ran, does not hide it. `step-name` (default `''`) names the
  step that runs the action, which must be in progress and which a job
  running steps in parallel needs; left empty, it is the one step of that
  job in progress. Keyed by `job.check_run_id`, a named step the jobs API
  does not list yet is taken as given, unless it is listed only as
  completed; set `step-name` on every caller, because the jobs API has
  listed a running job's steps as `[]` for minutes. A writer gate job that
  completed with `success` and lists no steps reads as a succeeded writer
  step, since that step cannot fail once its `success` write lands; any
  other conclusion with no steps fails closed.
  Both are looked up once per run, before any run listing:
  a read that does not resolve, or a jobs read that fails other than with
  HTTP 403 or 429, is read again, up to 9 reads over 120 seconds in all; a
  403 or 429 fails at once with no retry. Then the run fails
  closed with a warning naming the cause (no key, a job id not in this
  run, no job or more than one job in progress on the runner, or no
  single matching step).
  (`carry-forward-wait-seconds: '0'` alone never waits: it lists the runs
  only to verify a `success` and reads the status again after that listing,
  so it can still carry an older `success` across a full run that is queued
  or has not yet written its `pending` marker.)
- `record-pending: 'true'`, called as the first step of the full run's first
  job (for example `changes`). It marks `status-context` `pending` on the
  head SHA, so a contract-only run on that SHA while the lanes run reads
  `pending` and goes red instead of carrying an older `success` forward (a
  draft run's, for example). The full run's gate overwrites the marker with
  its verdict. It writes only on a same-repository pull request event that is
  not contract-only, and passes with a notice otherwise, so it is safe in a
  job that runs on every event. `results` is ignored.
- `rerun-contract-only-siblings: 'true'` on the `ci-status` step. After the
  full run records `success`, it re-runs, through
  `POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs`, every
  failed run of the same workflow on the SHA whose latest attempt skipped
  every job but one failed gate. Full runs and the run itself are never
  re-run. A re-run attempt keeps its original event, so it is contract-only
  again, reads the new `success`, replaces the red check run, and never
  re-runs anything itself. A refusal warns and does not change the verdict.
  With `yield-to-full-run` (or a carry-forward wait of `0`), a contract-only
  run still in flight at that point may have read the status before it was
  written and will finish red. GitHub's REST docs do not say a run in
  progress can be re-run, so the full run first waits up to
  `rerun-wait-seconds` (default `90`, `0` never waits), re-listing from 10
  seconds apart, backing off, until no sibling that is not known to be a full run (two or more jobs
  are running or ran) is in flight, then issues every re-run. The wait
  holds the full run's own `ci-status` check open, so keep it under the
  job's `timeout-minutes`; raise it where contract-only gate jobs queue
  longer for a runner. A polling contract-only run (a wait above `0`
  without yield) reads the success itself, so nothing waits for it, and
  neither does a holding one (`yield-wait-seconds` above `0`).
- `alias-jobs` on the `ci-status` step, while a repository renames its
  required gate job: the display names of jobs that only mirror the gate's
  conclusion under the old check name (a job that needs the gate, runs
  `if: always()` and exits with its result). Such a job runs on every
  event, so without this input a contract-only run reads as a full run,
  and a failed contract-only run whose alias failed too is not re-run. A
  carried `success` written before the rename is also found under the
  old gate name. Remove the input with the alias job.

A red contract-only check does not hold a merge in the meantime: GitHub's
docs do not say how several same-name check runs on one SHA are judged, and
on claude-code-plugins the merge gate followed the newest one in every case
measured, so the full run's later `ci-status` supersedes the red. Only
`success`, `skipped` and `neutral` satisfy a required check, so the red never
passes on its own. The remaining gap: a contract-only run still in flight
when the full run's `rerun-wait-seconds` wait ends is not re-run, and without
`yield-to-full-run` a re-run that reads the status before the full run's step
finishes reads `pending`; either one's message ends by saying to re-run it if
it stays red.

Permissions: the first job needs `statuses: write`; the `ci-status` job needs
`statuses: write` and `actions: write` (which covers the `actions: read`
`yield-to-full-run` and a wait above `0` need).

**GitHub API rate limits.** GitHub answers both a rate limit and a refusal
with 403 or 429, so every 403 or 429 prints its status, message and the
`x-ratelimit-remaining`, `x-ratelimit-reset`, `retry-after` and
`x-accepted-github-permissions` headers, and names a missing scope only for
"Resource not accessible by integration" or that last header. GraphQL
answers a primary rate limit with HTTP 200 and an error, so an `errors`
entry of type `RATE_LIMITED` is a rate limit too, and any other GraphQL
error fails the read. The step reads this run's workflow, and
`check-contract` reads the pull request and its comments, over GraphQL,
which draws on a separate rate limit from REST; the status list, run
listings and jobs stay on REST. A rate limit
waits `retry-after`, else until `x-ratelimit-reset` when remaining is `0`,
else 60 seconds, then retries once; a second limit, or a wait longer than
what is left of `rate-limit-wait-seconds` (default `60`, summed over the
step, at most `3600`), fails the call closed at once and prints the reset
time. The step never ends neutral, which a required check would count as a
pass. `check-contract` takes the same input. The two steps' caps plus
`rerun-wait-seconds`, the resend time below and the job's other work must
fit the job's `timeout-minutes`, and a wait never outlives a GitHub App installation
token's hour.

**Other failed calls and repeated reads.** A call is sent at most three
times. A 5xx or a network error is sent again after a full-jitter wait (0 to
4 seconds, then 0 to 8) when a resend cannot do a write twice: a read, a
GraphQL query, or the status write, which posts the same state again. That
can add up to 32 seconds to one call: two more sends GitHub may cut off at
10 seconds each, plus the waits. A GraphQL mutation, a comment create and a
re-run request are never sent again, nor is a read inside a poll, which the
next poll reads again; `check-contract` sends its advisory comment and label
calls once. Any other 4xx fails at once. A repeated REST read that GitHub answered with an
`etag` sends it as `If-None-Match`, and a `304` reuses the body read before;
the paginated status list sends none.

```yaml
jobs:
  detect-changes:
    permissions:
      contents: read
      statuses: write
    steps:
      - name: Mark the lanes verdict pending
        uses: melodic-software/ci-workflows/.github/actions/pr-require-checks/aggregate-results@<sha>
        with:
          record-pending: 'true'
      # ... change detection
  ci-status:
    if: always()
    timeout-minutes: 7
    permissions:
      contents: read
      statuses: write
      actions: write
    steps:
      - name: Aggregate lane results
        uses: melodic-software/ci-workflows/.github/actions/pr-require-checks/aggregate-results@<sha>
        with:
          yield-to-full-run: 'true'
          rerun-contract-only-siblings: 'true'
          step-name: Aggregate lane results
          results: ${{ needs.detect-changes.result }} ...
```

**To keep a wait instead, size the ceiling from the repository's own measured
full run, then derive `timeout-minutes` from it.**
`carry-forward-wait-seconds` must cover the wall
time the contract-only run may have to wait out: the queue wait plus the p95
wall of the full `ci` run on this repository. Set `timeout-minutes` to at
least that figure plus two minutes, then set `carry-forward-wait-seconds` to
`timeout-minutes * 60 - 60`.

The derivation runs in that direction and not the other: a ceiling sized 60
seconds under a pure aggregator's default budget cannot outlast the run it is
waiting for.
Worked examples: on
[claude-code-plugins#3777](https://github.com/melodic-software/claude-code-plugins/pull/3777),
a body edit one minute into a 4 to 5 minute full run waited 210 and 225
seconds of a 240-second ceiling, so that run shape needs 10 and 540. A `checks`
wall p95 of 158 s plus a serial `test` wall p95 of 1,088 s plus three queue
waits at a queue p50 of 165 s is 29.0 minutes, which gives 35 and 2040.

The 60-second margin is a **constraint, not a sizing rule**: a
ceiling at or above the job budget lets the job timeout preempt the
fail-closed error, which reports as a cancelled job rather than the
actionable message. Because the ceiling counts wall-clock time, the margin
holds at any ceiling size.

The `240` default therefore suits only a repository whose full run finishes in
well under two minutes. This repository's own `ci-status` uses
`yield-to-full-run`, `yield-wait-seconds` and `rerun-contract-only-siblings`,
without `record-pending`.

**Why a hold instead of this wait.** This wait can carry an older `success`
forward across a full run in flight; `yield-to-full-run` lists first, so a
hold cannot. Size `yield-wait-seconds` the same way, from the measured full
run. A hold costs two reads per poll, 30 seconds apart at first and
backing off to about 40. GitHub's docs do not say how
same-name check runs resolve; on a required `ci-status`
([pr-pipeline-sandbox#261](https://github.com/melodic-software/pr-pipeline-sandbox/pull/261),
2026-10-31, one head), the newest run decided: in progress over an older
`success` read `BLOCKED`, and a newer `success` stayed mergeable when an older
run ended `failure` after it.

A waiting run holds a fleet runner slot, or bills a hosted minute per minute,
for as long as it waits, so the ceiling is a real cost and not a free margin.
It is a ceiling, not a delay: the poll ends the moment a verdict settles or
nothing is left in flight.

### `pr-require-checks/check-contract`

the whole pull-request
contract in one step: the Conventional Commits title and the `do-not-merge`
label gate it, and issue linkage is advisory by default
(`linkage-mode: enforce` makes it gate); this composite is the only
implementation.
[Its README](../../.github/actions/pr-require-checks/check-contract/README.md)
states the behavior, permissions and consumer wiring.

### `pr-require-checks/report-ci-status`

the shared steps of a
consumer's `ci-status` job in one step (`check-contract`, the draft policy,
`aggregate-results`); this repository's own `ci-status` runs it through `$/`.
[Its README](../../.github/actions/pr-require-checks/report-ci-status/README.md)
gives the consumer job, why the first two steps never fail it, and the
reference trigger, concurrency and lane-gate copy.
