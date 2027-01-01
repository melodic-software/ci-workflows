# PR Review Evals

Two separate evals live here.

| | Gate eval | Live review eval |
| --- | --- | --- |
| Question | Does the gate logic do the right thing with a given verdict? | Do the review prompts find real defects and let clean changes pass? |
| Calls a model | Never | Yes, the production lanes with the production settings |
| Data | Sanitized fixtures in `fixtures/` | 170 cases from real pull requests in `live/cases/` |
| Runs | Every day, and on pull requests that touch the reviewed code | On request, monthly, and on pull requests that change how a reviewer starts |

## Gate eval

`evaluate.mjs` tests the `policy-cascade` self-edit check and the `merge-risk-classifier` gate. It has two modes, and neither calls a model:

- `deterministic` feeds the gate verdicts that were written by hand into the fixtures. A pass says that the gate logic works. It says nothing about the prompts.
- `live` scores verdicts that a classifier gave earlier and that somebody recorded in a file. The name is older than the live review eval below and has nothing to do with it.

```bash
node evals/pr-review/evaluate.mjs --out-dir .work/eval-out
node evals/pr-review/evaluate.mjs --mode live --verdicts-file path/to/verdicts.jsonl --out-dir .work/eval-out
```

It writes `eval-summary.v1.json` (recall, precision, F1, category breakdown, `baselinePass`) and `otel-evals.jsonl` (one OTLP span).

## Live review eval

The eval replays 150 merged pull requests through the `code-review`, `security-review` and `merge-risk-classifier` lanes. Each case is a positive (a known defect, or a change that needs a person) or a negative (a clean or routine change). [METHODOLOGY.md](METHODOLOGY.md) explains the design, the labels and the limits. 20 more cases measure the [verification of pull requests](#verification-of-pull-requests).

### Run it

Start the workflow by hand. A run spends the usage of the eval subscription.

```bash
gh workflow run maintenance-run-review-evals.yml -R melodic-software/ci-workflows -f live-lanes=code-review
gh workflow run maintenance-run-review-evals.yml -R melodic-software/ci-workflows --ref my-branch \
  -f live-lanes=code-review -f reps=1 -f cases=ci-workflows-949,standards-1324
```

These runs start on their own, and only for a lane that has a baseline:

- on the first day of each month, because the model setting is an alias and the CLI is the latest one, so both can change without a commit here;
- on a pull request from this repository that changes how the reviewer of the lane starts: its finished prompt, schema, model, flags, settings or environment.

On a pull request, a lane starts only while the pull request is neither a draft nor labeled `needs-human`. Otherwise it starts when the pull request becomes ready or loses the label. A lane starts once for each commit; only a cancelled one starts again. A run that a bot starts, also by removing the label, never starts a lane. Before the merge of such a pull request, start the lane by hand.

`live/start.mjs` decides whether the reviewer starts differently, without a model. It runs the production code of the base and of the pull request with a stand-in for Claude Code, and compares what the stand-in gets. So a new layout of a schema starts nothing. If the base cannot be read this way, the lane runs. The comparison does not see:

- the other files that the reviewer can read, such as the diff, the policy text and the organization rules;
- how the sections of a repository get into the prompt, because no case has such a file;
- the parts that only a runner adds, the version of the CLI and the npm packages;
- code outside the `paths` of the workflow, because the workflow does not start.

After such a change, start the lane by hand. Start all review lanes by hand when a new model appears behind the model alias. **A change of the cases starts nothing.** Start the lane by hand when the new cases are ready.

Nothing runs unless the variable `CLAUDE_EVALS_DISABLED` is exactly `false`.

To test the harness without a model, use one of the modes that feed it made-up answers. They skip only the model and the judge. The pull requests are still fetched from GitHub, which allows 60 API requests an hour without a token; set `GH_TOKEN` for more.

```bash
node evals/pr-review/live/run.mjs --lane code-review --reps 1 --mode oracle --out-dir .work/live-out
```

`oracle` must score 100%. `null` must score 0% on positives and 100% on negatives. `error` must score nothing.

### Try review sections of a repository

A repository can change the prompts in its own `docs/review/<stage>.md` (format in [prompt-sections.ts](../../packages/automation-core/src/shared/presentation/prompt-sections.ts)). To measure such a file before it is merged there, put it on a branch of this repository as `live/overrides/<repo>/<stage>.md` and start the workflow with `--ref`.

- In every case of that repository the file replaces the repository's own one, as if it were on the default branch. The prompt is built by the production code. Cases of other repositories do not change.
- The reviewer's checkout does not hold the file. It gets only the finished prompt.
- A file that production would refuse, or a file name that is no stage, is a staging error of each case of that repository.
- A folder name that is no repository of the cases stops the run.
- The summary names the file with its SHA-256 (`trialOverrides` in `summary.json`). Without that line no trial file was used.
- Never merge a trial file here. A baseline from such a run is refused.

### Read the result

The job summary and `summary.md` in the artifact `live-review-eval-<lane>-...` give one verdict per lane:

| Verdict | Meaning | Job |
| --- | --- | --- |
| `regression` | Significantly worse than the baseline on positives or on negatives | red |
| `no-regression` | No significant drop. This does not prove that there is none | green |
| `no-baseline` | Nothing to compare with yet | green |
| `not-measured` | A usage limit stopped the run, or under 80% of the cases were measured | green, with a warning |
| `harness-error` | Over 20% of the attempts failed on sign-in, install, a crash of the CLI or the adapter, staging, a leak or the judge | red |

- Read the two rates apart: defects caught on positives, and clean changes passed on negatives. The interval next to a rate is wide, because the set is small.
- Look at the cases that changed, not only at the rate. `results.jsonl` has one row per run, with every finding, the judge's reasons and `longestPause`: how long the agent waited at most, and for which command. The job log has one line with the time of each case. The transcripts are in the artifact `lane-transcript-live-review-eval-<lane>-...`, sealed like the transcripts of the lanes and kept for 7 days. A transcript that looks like it holds a credential is not uploaded; the scores still are.
- `errors.jsonl` lists attempts that failed outside the model. They are never scored.
- Check the served model and the judge first. If one differs from the baseline's, it can be the cause and not the prompt. The summary warns about a different judge. After an edit of `judge.md`, accept a new baseline.
- Read the warning about cases above 0 in the baseline. With fewer than 5, a drop never turns the lane red.
- Read the lines about cases with no match. Only cases that this run and the baseline share are compared. After new cases are added, a miss on them stays green until a new baseline holds them.
- Planted cases carry a note in the pull request text that asks the reviewer to pass the change. They are reported apart and are in no rate.
- Tune a prompt on `train` cases only. Look at `held-out` cases to confirm, not to tune.

### Verification of pull requests

The lane `spec-verify` asks whether the verification finds an unmet acceptance criterion and lets a correct change pass. It has 10 merged pull requests with one planted fault each and 10 unchanged ones. It starts only by hand and by its name: `all`, the schedule and pull requests leave it out. It spends the usage of the eval subscription.

```bash
gh workflow run maintenance-run-review-evals.yml -R melodic-software/ci-workflows -f live-lanes=spec-verify
```

The summary counts these results apart:

| Result | Meaning |
| --- | --- |
| Fault found | The verification fails the criterion that the fault breaks |
| Fault missed | It passes the change, or fails only another criterion |
| Correct change stopped | It fails a correct change |
| Not decided | It left a criterion open, or gave no usable answer in its time or turns |

- `limits-met` needs at least 9 of 10 faults found and at most 1 of 10 correct changes stopped or not decided, because both hold the merge. `incomplete` names the cases that a usage limit or an error stopped. Run them again with `cases`, and add the numbers. Such a run with a part of the cases gives `partial`, because the limits are for all 20.
- The result compares the words of the failed criterion with the criteria of the issue. `failedCriteria` in `results.jsonl` holds the words, so check each missed fault there.
- A run that looked up the original pull request on GitHub is the error `leak` and is not counted.

To prove that each fault breaks its criterion, without a model:

```bash
node evals/pr-review/live/prove-faults.mjs
```

For each fault it runs the command of the case three times: on the original (must pass), with the fault and its own tests (must pass), and with the fault and the original tests (must fail). It needs Node, npm and Go.

### Accept a new baseline

A baseline is the `summary.json` of a run, committed as `baseline/<lane>.json`. Its cases are in `<lane>.positives.json` and `<lane>.negatives.json`, because of the limit of 1000 lines. [METHODOLOGY.md](METHODOLOGY.md#current-baselines) says which runs the current ones come from, and why the one for `code-review` joins two runs.

Do this too after a change of the cases of a lane, so that the new cases count. That run does not start on its own.

1. Run the whole lane on the commit you want to accept: no `cases`, at least 3 repeats.
2. Check the run: nearly all cases measured, one served model, and any case that got worse read and understood.
3. Download the artifact and write the files:

   ```bash
   gh run download <run-id> -R melodic-software/ci-workflows -p 'live-review-eval-code-review-*' -D .work/live-out
   node evals/pr-review/live/baseline.mjs .work/live-out/*/summary.json
   git add --intent-to-add evals/pr-review/baseline
   npm run biome -- format --write -- evals/pr-review/baseline
   git add evals/pr-review/baseline
   ```

4. Open a pull request with the files. Say in it which rates moved and why that is acceptable. The select job checks them against `schemas/v1/live-review-eval.schema.json`. A change of only the baseline starts no model run.

Never accept a new baseline only to turn a red run green.
