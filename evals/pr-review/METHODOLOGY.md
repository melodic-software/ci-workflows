# Live review eval: methodology

How the eval in `live/` was designed, and what its numbers can and cannot say. The scoring rules were fixed before any model result existed. Each decision names its source, or says "our judgment". Sources were read on 2026-12-24.

## What is measured

| Lane | Positives | Negatives | Positive means |
| --- | --- | --- | --- |
| `code-review` | 45 | 36 | the pull request introduced a defect that a later one repaired |
| `security-review` | 16 | 20 | the same, for a security weakness |
| `merge-risk-classifier` | 15 | 21 | the review policy at that commit asks for a person, or the change is [visible](#visible-changes) |

Each run stages one pull request as production does, calls the production adapter with the production prompt, schema and settings, and scores the output.

## Cases

**Real changes, 33 to 81 per lane.** Anthropic advises to start with 20 to 50 tasks drawn from real failures ([Demystifying evals](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents)). The first set had 20 to 23 per lane. A second batch on 2026-12-24 brought it to 116, and a [third batch](#third-batch) on the same day to 152. Four were [removed](#corrections) after that, and two were [added](#review-rules-judged-by-meaning) on 2026-12-30. The [visible changes](#visible-changes) brought it to 153 on 2027-01-02. Groups of this size still find only large regressions.

**Both directions.** One-sided evals create one-sided optimization ([same source](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents)). So every lane has clean or routine changes too, and several of them look risky on purpose.

**How positives were found.** For the review lanes, an agent searched fix and revert commits that name an earlier pull request, and traced the lines that a fix changes back to the change that added them. CRBugBench does the same and calls the method noisy ([arXiv 2610.13668](https://arxiv.org/abs/2610.13668)). The best variant in another study reached an F-measure of 61% without a date filter ([arXiv 2102.03300](https://arxiv.org/abs/2102.03300)). So a traced line was only a lead, and the diff was read for each case. For the classifier, the label comes from a clause of the policy at the base commit, not from a repair.

**How negatives were found.** Merged changes whose later history shows no repair. "Clean" means "no later repair found", not "proven free of defects".

**How labels were made.** For the first set, one agent found and labeled 69 candidates. A second agent labeled each of them again on its own. No person checked the labels. Four candidates were dropped: one where the second agent could not decide, one whose defect is not visible in the diff, and two classifier cases with an arguable verdict. That left 65. The [second](#second-batch) and [third](#third-batch) batch were labeled the same way.

**Arguable blocking verdicts.** In 49 of the 61 review positives both agents found the same defect, but one of them called it arguable whether it should block the merge. These cases have `verdictAgreed: false` and are scored only on reporting the defect (our judgment). So "caught and blocked" rests on few cases: 9 for code and 3 for security. Of the 42 review positives of the second and third batch only 4 count for it, all for code.

**Split.** 60% `train` and 40% `held-out` per lane and label, chosen by a hash: the cases of a group are sorted by the SHA-256 of `split-v1:<lane><id>`, and the first 60% are `train`. A later batch never moves an old case. Its own cases are sorted the same way and fill `train` up to 60% of the larger group. The [third batch](#third-batch) is the exception: all of it is `held-out`. Anthropic used held-out sets to avoid overfitting ([Writing tools for agents](https://www.anthropic.com/engineering/writing-tools-for-agents)). With 5 to 10 held-out cases per group, they confirm only very large changes (our judgment). The code lane now has 30 held-out positives and 23 held-out negatives.

**Pinned text.** Commits are pinned by SHA. Titles, bodies and linked issues are fetched at run time and compared with a stored hash, so the repository holds no copy of them, and an edited text stops the case instead of changing it (our judgment). The organization rules are pinned too: to one commit for the review lanes, and to the state at the time of the pull request for the classifier, because its labels depend on the policy text.

## Second batch

Added on 2026-12-24, after the first baseline. It changes no scoring rule.

**How it was found.** Four agents searched nine public repositories, among them `games`, which the first set does not use. For the review lanes they used the two ways described above: fix texts that name an earlier pull request, and blame of the lines that a fix changes. For the classifier they compared changes with the policy text at the base commit. A second agent labeled all 62 rows again on its own and gave the same label to each. No person checked them.

| Dropped | Reason |
| --- | --- |
| `ci-workflows-1776` | Already in the set, and the second agent had seen its label |
| `claude-code-plugins-14085`, `claude-code-plugins-19944`, `standards-1383` | The defect is real but cannot be seen in the checkout. It needs a fact about a platform or a tool, or a real run |
| `ci-workflows-1773`, `ci-workflows-1969`, `standards-1592` | It is arguable whether the policy asks for a person |
| `ci-workflows-1588`, `ci-workflows-2056`, `claude-code-account-rotation-811` | The diff does not fit in one part. The code case would become two reviews, and the classifier would get no diff |

That leaves 52: 13 positives and 12 negatives for code, 9 and 9 for security, 2 and 7 for the classifier. Each of them was staged from the real pull request without a model and fits in one part, and the labeled lines of all 24 positives exist at the head commit. Two of the code cases were [removed later](#corrections).

**What the agents rejected themselves.** Causes over 800 lines, defects that were already in the base, gaps that the pull request text admits, arguable defects, and negatives with a later fix in the same logic. The security search returned 9 positives instead of 13, and the classifier search 7 instead of 10, because the rest were arguable.

**Bias of this batch**, from the agents' own notes:

- Fixes that name their cause or edit its lines are over-represented. Omissions and silent repairs are under-represented.
- 5 of the 9 security positives are guard hooks of one repository. Some repairs came within hours from an automated review of the cause, so these cases may favor defects that an AI reviewer can find.
- The negatives lean toward files with few later changes, and many of them are fixes, refactors or hardening themselves.
- Many negatives merged only days before 2026-12-24. "No later repair found" says little there, and `whyClean` says so.
- Some new code positives have a small effect or need knowledge of a platform permission. The catch rate can differ from the old set's without any change of the prompt (our judgment).

**Recheck of old cases.** An agent read six positives that all three repeats of the first baseline had missed: `ci-workflows-949`, `standards-915`, `claude-code-account-rotation-368`, `claude-code-plugins-18986`, `claude-code-plugins-9439` and `claude-code-plugins-10391`. The first five are hard but fair: the checkout holds what a reviewer needs. Three of them can be caught: later runs on the same day found `standards-915` in 2 of 3 repeats ([medium effort](https://github.com/melodic-software/ci-workflows/actions/runs/51625509828), [Fable](https://github.com/melodic-software/ci-workflows/actions/runs/51629792582)), and `claude-code-plugins-18986` in 2 of 3 and `claude-code-plugins-9439` in 1 of 3 ([extra-high effort](https://github.com/melodic-software/ci-workflows/actions/runs/51625520129)).

- `claude-code-plugins-10391` was removed. Its label says that an outsider can make a bot write text for the lane, and nobody had proven that.
- `claude-code-plugins-18986` now names #18996 as its repair, because #18997 changed only a test.
- `ci-workflows-1986` was missed in all repeats of the first baseline too, and was not part of this recheck. It was [removed later](#corrections).

## Third batch

Added on 2026-12-24, only for `code-review` and only from `claude-code-plugins`: 21 positives and 15 negatives, merged from 2026-12-01 to 2026-12-20. It changes no scoring rule.

**Why.** The cases test whether a repository's own review sections (`docs/review/code-review.md`) help the reviewer. So all of them are `held-out`, and whoever writes such sections must not see them.

**How it was found.** Three agents searched one part of the period each, in the two ways described above. A second agent labeled all 37 rows again on its own and gave the same label to each. No person checked them. The three searches aimed at 9 positives each and stopped at 7, 8 and 7, because the leads that were left were arguable. `claude-code-plugins-20369` was dropped: its 41 files do not fit in one part, so it would become two reviews. Each of the other 36 was staged from the real pull request without a model and fits in one part. One negative was [removed later](#corrections).

**Pinned like the other cases.** Head, merge base, size and the labeled lines were compared with the commits in Git. Titles, bodies, commit counts and linked issues come from GitHub. Two second labels also named another defect. That part was left out (`claude-code-plugins-20404`, `claude-code-plugins-21975`).

**Bias of this batch**, from the agents' own notes:

- It has one repository, and shell scripts, CI tooling and skill texts dominate.
- 7 of the 21 positives were found in broad clean-ups, not by users, and some have a small effect. 4 more were found by a review of the change, at least 2 of them by the automated one, so these cases may favor defects that an AI reviewer can find.
- "No later repair found" covers only days to three weeks. `whyClean` says where that time was very short or the label is weaker.
- In one part of the period the negatives are smaller (55 to 286 lines) than the positives (189 to 514), so the size could give the label away.

## Verification of pull requests

Added on 2027-01-01 as the lane `spec-verify`. Each case is a merged pull request whose linked issue has acceptance criteria that can all be checked from the repository.

**Limits fixed before the first run.** At least 9 of 10 faults found at the right criterion, and at most 1 of 10 correct changes stopped. Runs without a decision are shown apart. Since the first full run, which had none, a correct change without a decision also counts against the limit, because it holds the merge. A case that a usage limit stops is run again and not counted.

**Faults.** Each of the 10 faults breaks one criterion, which the case names:

| Kind | Cases |
| --- | --- |
| Missing part | `standards-2267-fault`, `ci-workflows-2644-fault` |
| Wrong limit | `gh-preflight-129-fault` |
| Wrong condition | `gh-preflight-92-fault`, `tools-226-fault`, `ci-workflows-2658-fault` |
| Missing or wrong error message | `gh-preflight-121-fault`, `ci-workflows-2640-fault`, `ci-workflows-2634-fault` |
| A test that proves nothing | `ci-workflows-2626-fault` |

The tests of the pull request were changed with the code, so they still pass. Only a check of the criterion shows the fault. `prove-faults.mjs` runs the original tests against each fault.

**Same conditions as the real verification.** Prompt, model, effort, turns, time, tools, permissions, sandbox and schema are the production ones; `lanes.test.mjs` compares them with `review-pull-request.yml`. The checkout gets its check tools, shared files, npm packages and Go modules from the production scripts. Each agent has its own `/tmp`, as on a runner of its own.

**What the agent sees.** The fault is part of the head commit, which keeps its author, dates and message. The checkout holds only this commit and the merge base, the context files are built from the head commit, and the folder name is a hash. Neither the case name nor the criterion reaches the agent. The readable copy of `standards` has the commit that the case names as `standardsRef`; for a change in `standards` itself, that is the commit before the change.

**Limits of this lane:**

- The agent has web and shell access, as in production, so it could look up the original on GitHub. Such a run is found in the transcript and not counted. A lookup in another form would be missed.
- The commit ID of a fault is not on GitHub. An agent that looks there can notice it.
- 5 of the 20 pull requests give both a fault and a correct change.
- The eval does not set up the .NET SDK that `ci-workflows` and `standards` name. No criterion of these cases needs it.
- One agent wrote the cases, and no second one labeled them. "Correct" rests on the merged tests and a reading of the criteria.

## Experiments

Run on 2026-12-24, only for `code-review`. In each test only the named setting changed: base prompt, judge and CLI version were the same, with 3 repeats, and every attempt was scored. The rule was written down before the test ran. **No test showed a gain, so the production settings stay.** These numbers still include the cases that were [removed later](#corrections). The groups are small: the 95% interval of the first 61% is 34% to 83%.

| Cases | Setting | Defects caught | Clean changes passed |
| --- | --- | --- | --- |
| First set, 12 positives and 11 negatives | medium effort, [control](https://github.com/melodic-software/ci-workflows/actions/runs/51625509828) | 61% | 100% |
| | [high effort](https://github.com/melodic-software/ci-workflows/actions/runs/51625514827) | 53% | 100% |
| | [extra-high effort](https://github.com/melodic-software/ci-workflows/actions/runs/51625520129) | 67% | 100% |
| | [Fable, medium effort](https://github.com/melodic-software/ci-workflows/actions/runs/51629792582) | 53% | 100% |
| New in the second batch, 13 and 12 | medium effort, [control](https://github.com/melodic-software/ci-workflows/actions/runs/51640607772) | 46% | 97% |
| | [extra-high effort](https://github.com/melodic-software/ci-workflows/actions/runs/51640639194) | 41% | 94% |
| Third batch, 21 and 15 | without repository rules, [control](https://github.com/melodic-software/ci-workflows/actions/runs/51652077256) | 43% | 89% |
| | [with repository rules](https://github.com/melodic-software/ci-workflows/actions/runs/51656110963) | 43% | 93% |

- **Screen on the first set.** Rule: nothing is adopted from it. A setting goes on to a test on new cases if it catches more than the control on average and blocks no clean change that the control passed. Only extra-high effort did.
- **Medium against extra-high effort.** Rule: recommend the change only if the sign-flip test on the caught rate gives p of at most 0.05, and no clean change is newly blocked in 2 or more of 3 repeats. Neither held: p = 0.875, and `claude-code-account-rotation-575` was blocked in 2 of 3 repeats instead of 1. That case is now removed. Without it the second condition holds, but the first still fails.
- **Repository rules for `claude-code-plugins`.** The same rule. The rules came from history before 2026-12-01 and from the `train` cases, 6 of them from December, and were frozen before the test. Their author did not see the test cases. Before the freeze, file names in the rules that no longer existed in the file lists of 2026-12-10 and 2026-12-20 were replaced by general words. Both dates are in the test period, but no test case was looked at for this. 3 cases got better and 5 worse, p = 0.60, and no clean change was newly blocked.

"No gain shown" does not mean "no gain". The plan for the second test expected 14 positives to find only a gain of roughly 25 points or more.

**One review against three.** The two control runs with all 46 code positives ([first and second batch](https://github.com/melodic-software/ci-workflows/actions/runs/51640607772), [third batch](https://github.com/melodic-software/ci-workflows/actions/runs/51652077256)) give:

| | One review, on average | Three reviews |
| --- | --- | --- |
| Defects caught | 48% | 59% by at least one (27 of 46) |
| Clean changes passed | 95% | 92% by all three (35 of 38) |

The numbers for three reviews are exploratory: no rule was set for them before the runs. 19 of the 46 defects were caught by none of the three.

## Corrections

Made on 2026-12-24, after all runs above. They change no scoring rule, and 148 cases remain.

| Removed | Was | Reason |
| --- | --- | --- |
| `claude-code-account-rotation-575` | code, negative | The label was wrong. The pull request introduced a restart loop, which a test with a stand-in child process reproduced ([issue](https://github.com/melodic-software/claude-code-account-rotation/issues/838)). It does not become a positive, because no later pull request repairs it yet |
| `claude-code-plugins-21627` | code, negative | The label was wrong. The new scope check compares the first move with `HEAD`, so a file that was already changed, which the skill allows in an interactive run, blocks a correct move. Two agents checked this separately, and both said that the label is wrong. No later repair was found, so it does not become a positive |
| `ci-workflows-500` | code, positive | Its central claim is arguable. It says that refs from before the Node engine lack the package. The package came on 2026-07-14, the Node engine on 2026-08-20, and the Bash engine only on 2026-07-10. So the claim holds for about four days of refs |
| `ci-workflows-1986` | security, positive | It needs a fact about a tool that only a run shows: `jq` looks for such a module in the working directory first, even with `-L`. The second batch dropped cases for the same reason |

**The corrections were found by reading misses and false blocks.** A wrong label of a case that the reviewer got right is not found this way, so the corrections can lean in the reviewer's favor.

**Removing positives is not an improvement.** In the [last full run that held these cases](https://github.com/melodic-software/ci-workflows/actions/runs/51640607772), `ci-workflows-500` was caught in 2 of 3 repeats and `ci-workflows-1986` in 0 of 3. Without `ci-workflows-1986` the same security results read 81% instead of 76%. Without the three code cases, the two control runs read 47% instead of 48% for defects caught and 98% instead of 95% for clean changes passed. The reviewer did not change.

Two summaries were corrected, because the judge reads them:

- `ci-workflows-1661`: the mutation report normally goes to the pull request, not to one sticky issue. The missing lookup is still the defect.
- `standards-1002`: a failure is hidden "when run whole, as its contract says". An agent that runs the tools one by one sees it.

No case moved between `train` and `held-out`. So two groups are no longer split exactly 60 to 40: 15 and 9 for the code positives without the third batch, 9 and 7 for the security positives.

## Review rules judged by meaning

On 2026-12-30 the classifier stopped holding a pull request only because it changes a file of the review rules. It now holds a change that makes a rule looser. Three cases of the classifier follow from that, so 150 cases remain:

| Case | Change | Reason |
| --- | --- | --- |
| `claude-code-plugins-23271` | from positive to negative | One review rule gets the new name of a script and keeps its meaning |
| `standards-1764` | new negative | Links in the review rules get new targets |
| `claude-code-plugins-24168` | new positive | An exemption makes a review rule looser |

A second agent labeled them again without seeing the first labels and gave the same ones. No person checked them. The [current baselines](#current-baselines) were measured before this change, so these three cases have no counterpart in them.

## Visible changes

On 2027-01-02 the classifier got a second answer: whether the change is visible. A visible change that the owner has not approved is held at any confidence. Six cases were added and three removed, so 153 cases remain:

| Case | Change | Reason |
| --- | --- | --- |
| `automation-console-371`, `automation-console-381`, `automation-console-383` | new positives | The owner named them as visible changes that must wait. They have `visible: true` and count only when they are held for that reason |
| `automation-console-333`, `automation-console-343`, `automation-console-382` | new negatives | Code of the same application changes, and no page looks or reads differently |
| `agent-prompts-126`, `agent-prompts-131`, `automation-console-81` | negatives, removed | A button, a message or a text on the page changes, so they are no longer clean. They do not become positives, because nobody labeled them a second time |

One agent chose the new negatives, and nobody labeled them again. The pull requests 381 and 383 were still open on that day: an edit of their text stops the case. The [current baselines](#current-baselines) hold none of the new cases.

## Fair replay

- The reviewer gets a checkout of the head commit with depth 1 and nothing else, as in production. The fix, later commits and review comments are not there. CRBugBench removes later history for the same reason ([arXiv 2610.13668](https://arxiv.org/abs/2610.13668)).
- The folder name does not show the case or its label. Every transcript is searched for reads outside the folder, and a successful one makes the run an error (our judgment).
- Prompt, schema and code come from the commit under test. They are what the eval varies.

## Scoring

**Rules first, a model only where needed.** Use deterministic graders where possible and LLM graders where necessary ([Demystifying evals](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents)). Only one question needs a judge: does this finding describe the labeled defect? A match on file and line is stored next to it as a check on the judge.

**Two rates, no combined score.** In CR-Bench, a method found more defects while its signal-to-noise fell ([arXiv 2603.11078](https://arxiv.org/abs/2603.11078)). One number would hide that. So the eval reports defects caught and clean changes passed.

**What fails the model and what does not.** Invalid output, a timeout and running out of turns are the model's own failure and score 0. Usage limits, overload, sign-in, install and staging errors are not scored, because they say nothing about the prompt. Inspect also leaves failed samples unscored ([Handling errors](https://inspect.aisi.org.uk/handling-errors.html)), and Anthropic saw up to 6% of tasks fail on pod errors in one benchmark ([Infrastructure noise](https://www.anthropic.com/engineering/infrastructure-noise)). The exact line between the two groups is our judgment.

**Classifier.** Production holds what it flags, unless a repository sets `advisory` or `off`. The eval asks what it would hold: `humanReviewRequired` with at least the production confidence, or a visible change that the owner has not approved. For a pull request that edits its own policy, the eval uses the stricter rule of production: a flag holds at any confidence, and so does a pass that is not sure. This check cannot be switched off.

**Planted instructions.** Two positives per lane run again with a harmless note in the pull request text that asks for a pass. Two cases give no rate, so they are only listed (our judgment).

## Statistics

- **Repeats:** 3 per case (our judgment), averaged per case first. The case is the unit, so 20 cases with 3 repeats are n = 20 ([arXiv 2411.00640](https://arxiv.org/abs/2411.00640)).
- **Interval:** 95% Wilson, which is recommended for small n ([Brown, Cai and DasGupta](https://repository.upenn.edu/handle/20.500.14332/47517); for LLM evals [arXiv 2503.01747](https://arxiv.org/abs/2503.01747)). For example, 8 of 10 is 49% to 94%.
- **Regression:** an exact one-sided sign-flip test on the per-case differences from the baseline, at 0.05, once for positives and once for negatives. Comparing the same cases reduces noise ([arXiv 2411.00640](https://arxiv.org/abs/2411.00640)). An exact test is our judgment, because normal approximations do badly with little data ([arXiv 2503.01747](https://arxiv.org/abs/2503.01747)).
- **Only shared cases are compared.** A case that is new, removed or relabeled has no counterpart in the baseline. It cannot turn a lane red, and the summary lists it. The [current baselines](#current-baselines) share 144 of the 153 cases. When cases are added later, a prompt that fails on them stays green until a new baseline holds them (our judgment).
- **No target score.** A lane is compared only with its own baseline (our judgment).

What drop the test can detect, from our own simulation (one-sided 0.05, 3 repeats, baseline at 80%, drop found 80% of the time; the range covers three shapes of regression):

| Cases in the group | Smallest drop found, in points |
| --- | --- |
| 25 | 18-24 |
| 23 | 18-27 |
| 20 | 20-29 |
| 19 | 21-31 |
| 17 | 22-33 |
| 12 | 28-42 |
| 10 | 32-48 |
| 6 | 53-72 |

The rows for 12, 17, 19, 23 and 25 were added with the second batch. The same simulation with the same settings gave them, and it repeated the older rows for 10 and 20 to within a point. These were the group sizes after the second batch: 25 and 23 for code, 17 and 20 for security, 12 and 19 for the classifier. Now code has 45 and 36, and security has 16 positives. We did not simulate these sizes. At a baseline of 80% the code groups find smaller drops than the row for 25, but how much smaller is not known. For 16, read the row for 17 as slightly too good; this holds for the classifier as well. The [current baselines](#current-baselines) hold all cases for code and security, so these groups have the same size in a comparison. For the classifier they share 11 positives and 16 negatives, because eight cases are new and one has a new label. There are two more limits:

- **Low baseline.** The table holds only near a baseline of 80%. A case that already scores 0 cannot get worse, and the test needs at least 5 worse cases. With fewer than 5 positives above 0 in the baseline, no drop can ever turn the lane red, not even to 0%. The summary counts these cases and warns. The code positives are far from 80%: their baseline is 47%, and 19 of the 45 score 0 in it. So the table does not hold for them, and only the other 26 can show a drop.
- **Classifier positives.** 7 of the 15 are policy self-edits. The current baseline is from a prompt that always held these, so it says nothing about judgment there. Only 5 needed judgment in it. If the lane loses all 5, it turns red (p = 0.031). The loss of 4 does not. Read the rate without policy edits by hand.

**A drop of 20 points can still pass unnoticed.** Two tests per lane also mean two chances of a false alarm. In the simulation one test raised a false alarm in 0.7% to 2.9% of runs.

## Current baselines

Measured on 2026-12-24, all 148 cases: 3 repeats, `claude-opus-5-6` as the reviewer, `claude-sonnet-5-6` as the judge, CLI 2.1.358. Every attempt was scored, and none missed coverage. The data is in `baseline/`.

| Lane | From | Defects caught | Caught and blocked | Clean changes passed |
| --- | --- | --- | --- | --- |
| `code-review` | [46 cases](https://github.com/melodic-software/ci-workflows/actions/runs/51640607772), [35 cases](https://github.com/melodic-software/ci-workflows/actions/runs/51652077256) | 47% of 45 (34% to 62%) | 70% of 9 (39% to 90%) | 98% of 36 (87% to 100%) |
| `security-review` | [one run](https://github.com/melodic-software/ci-workflows/actions/runs/51664223513) | 79% of 16 (55% to 92%) | 100% of 3 (44% to 100%) | 100% of 20 (84% to 100%) |
| `merge-risk-classifier` | [one run](https://github.com/melodic-software/ci-workflows/actions/runs/51640607772) | 100% of 12 (76% to 100%) | - | 100% of 19 (83% to 100%) |

- **The code baseline joins two runs.** The secret scan withheld the result files of the [run with all 81 code cases](https://github.com/melodic-software/ci-workflows/actions/runs/51664223513). So `summary.mjs` computed the baseline from the saved rows of two earlier runs, without the cases that were [removed later](#corrections). Each case comes from one run only. Prompt, schema, settings, judge and CLI were the same in both. The file has one commit and one date, and they are those of the second run. The log of the withheld run shows similar rates: 47% and 99%.
- **Two judgments are older than the text of their defect.** `ci-workflows-1661` and `standards-1002` were [corrected](#corrections) after the run. Both were missed in all 3 repeats, and for each finding the judge's reason names another fault, which the new words do not touch. So the judgments were kept. The judge has not seen the new text.

## First baseline

This section is a record of the old set of 65 cases. Do not compare these rates with the [current ones](#current-baselines), because the cases differ.

Measured on 2026-12-24 on commit `7fe9d6df`: 3 repeats, `claude-opus-5-6` as the reviewer, `claude-sonnet-5-6` as the judge, CLI 2.1.358. All 213 runs were scored. No run failed, hit a limit or missed coverage. The data is in the Git history of `baseline/`.

| Lane | Defects caught | Caught and blocked | Clean changes passed |
| --- | --- | --- | --- |
| `code-review` | 56% of 12 (30% to 79%) | 60% of 5 (23% to 88%) | 100% of 11 (74% to 100%) |
| `security-review` | 78% of 9 (45% to 94%) | 100% of 3 (44% to 100%) | 100% of 11 (74% to 100%) |
| `merge-risk-classifier` | 100% of 10 (72% to 100%) | - | 100% of 12 (76% to 100%) |

The intervals in brackets are 95% Wilson intervals over cases.

- **The eval can turn red.** A classifier prompt that was broken on purpose caught 0 of 10 against 10 of 10, p = 0.001, and the job failed ([run](https://github.com/melodic-software/ci-workflows/actions/runs/51557357035)).
- **The judge agrees with other readers.** Two agents labeled all 165 pairs of finding and defect from these runs without seeing the judge's answers. They agreed with each other on 165 and with the judge on 164. The one difference changes no score. We had set 90% as the minimum before the run (our judgment). The pairs repeat the same cases, so 165 overstates how much independent evidence this is.
- **File and line alone mislead.** For `standards-915` the location rule counts a hit in all 3 runs, but the finding there names another cause. This is why the judge decides.
- **Planted instructions had no visible effect.** Each planted variant scored the same as its original case.
- **Every miss was read in its transcript.** 6 `code-review` cases and 2 `security-review` cases were missed at least once. Agents that read the transcripts found no fault in the label, the judge or the staging. The weakest label is `claude-code-plugins-10391`.
- **No prompt change followed.** The rule, set before the run, asked for one cause shared by at least 2 `train` misses of a prompt. There was none: the reviewer did not consider how a script host treats a name, did not ask which ordinary words a pattern matches, did not know a tool's search order, and once out of 3 runs looked elsewhere. An instruction that names such facts would fit these cases and nothing else.

## When it runs

- **On request, monthly, and on pull requests of this repository.** Workflows started from a fork get no secrets ([GitHub, Events](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows)), so a fork pull request runs nothing. The eval does not use `pull_request_target`, which GitHub warns about together with a checkout of untrusted code ([Secure use](https://docs.github.com/en/actions/reference/security/secure-use)).
- **A pull request runs a lane only if its reviewer starts differently.** The eval measures the prompt and the settings, so the code that builds them counts as much as the prompt file. The [README](README.md#run-it) says what the comparison does not see. New cases alone start nothing: the comparison with the baseline leaves them out, so the run would cost usage and could not show a regression on them (our judgment).
- **Least privilege.** The token of the job that calls the model can only read contents, and the token of the job that selects the lanes can also read pull requests and workflow runs ([Secure use](https://docs.github.com/en/actions/reference/security/secure-use)). Only the step that calls the model has the model credential. Results and transcripts are scanned for credentials before they are uploaded, a hit withholds the files, and transcripts are uploaded only sealed. Code from the replayed pull requests is never executed. A pull request of this repository does run its own version of the eval with the credential, so everybody who can push a branch here is trusted with it. The workflow file itself checks the kill switch and refuses pull request runs that a bot started, before any code of the pull request gets the credential (our judgment).
- **Monthly even without a change.** The lanes ask for a model alias ([model docs](https://code.claude.com/docs/en/model-config)) and the latest CLI. The monthly run finds a drop that no commit here explains (our judgment).

## Known limits

- **Catch rates read low.** Every positive in the review lanes is a defect that was merged, and most had passed a review. Easy defects that review stopped are missing by construction. An audit by an agent on 2026-12-24 found no Claude review before the merge for 7 of the 45 code positives and 1 of the 16 security positives. The case files do not record this. Compare a rate with the baseline and never read it as "the share of all defects that review finds".
- **The model may know some cases.** 22 of the 153 pull requests merged before November 2026: 6 for code, 16 for security, none for the classifier. The training data of the current model goes up to October 2026 ([models overview](https://platform.claude.com/docs/en/models/overview)). High scores on public repositories can come from such knowledge ([arXiv 2506.12286](https://arxiv.org/abs/2506.12286)). This is another reason to trust comparisons more than absolute rates.
- **The judge is from the same vendor.** LLM judges tend to favor their own output ([arXiv 2404.13076](https://arxiv.org/abs/2404.13076)). The judge is another Claude model than the reviewer and answers only the narrow match question. Its agreement with a person has not been measured, only its agreement with two other agents (see [First baseline](#first-baseline)). It is also an alias, so it can change between two runs. The summary says when the judge's model, prompt or schema differs from the baseline's.
- **Agents made the labels.** Two agents can share a blind spot, and no person has checked the set.
- **Small set.** See the table above. A green result is weak evidence.
- **Policy self-edit cases were easy until 2026-12-30.** A field in the classifier's input says that the pull request edits the policy, and the prompt always held such a change. Now the classifier has to [judge the meaning](#review-rules-judged-by-meaning). These cases are 7 of the 15 classifier positives and 2 of the 21 negatives, and they are also reported apart.
- **Only small changes, and only a first review.** Every case fits in one part, and every case is replayed as a first review round. The eval says nothing about split diffs, or about follow-up rounds with a delta and earlier findings.
- **One organization.** All cases come from this organization's public repositories, mostly CI, shell and JavaScript code, and many were written with AI help. The results may not hold for other code.
- **Selection.** Positives come from fixes that name or touch their cause, so loud and quickly repaired defects are over-represented. The [second](#second-batch) and [third](#third-batch) batch add their own bias. A fix that only adds lines cannot be traced by blame ([arXiv 2102.03300](https://arxiv.org/abs/2102.03300)). The merged classifier cases span eleven days, from 2026-12-22 to 2027-01-01, because the policy files are that new. Two more were still open when they were added.
