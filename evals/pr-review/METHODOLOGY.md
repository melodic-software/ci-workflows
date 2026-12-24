# Live review eval: methodology

How the eval in `live/` was designed, and what its numbers can and cannot say. The scoring rules were fixed before any model result existed. Each decision names its source, or says "our judgment". Sources were read on 2026-12-24.

## What is measured

| Lane | Positives | Negatives | Positive means |
| --- | --- | --- | --- |
| `code-review` | 12 | 11 | the pull request introduced a defect that a later one repaired |
| `security-review` | 9 | 11 | the same, for a security weakness |
| `merge-risk-classifier` | 10 | 12 | the review policy at that commit asks for a person |

Each run stages one pull request as production does, calls the production adapter with the production prompt, schema and settings, and scores the output.

## Cases

**Real changes, about 20 per lane.** Anthropic advises to start with 20 to 50 tasks drawn from real failures ([Demystifying evals](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents)). We are at the low end of that range, which finds only large regressions.

**Both directions.** One-sided evals create one-sided optimization ([same source](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents)). So every lane has clean or routine changes too, and several of them look risky on purpose.

**How positives were found.** For the review lanes, an agent searched fix and revert commits that name an earlier pull request, and traced the lines that a fix changes back to the change that added them. CRBugBench does the same and calls the method noisy ([arXiv 2610.13668](https://arxiv.org/abs/2610.13668)). The best variant in another study reached an F-measure of 61% without a date filter ([arXiv 2102.03300](https://arxiv.org/abs/2102.03300)). So a traced line was only a lead, and the diff was read for each case. For the classifier, the label comes from a clause of the policy at the base commit, not from a repair.

**How negatives were found.** Merged changes whose later history shows no repair. "Clean" means "no later repair found", not "proven free of defects".

**How labels were made.** One agent found and labeled 69 candidates. A second agent labeled each of them again on its own. No person checked the labels. Four candidates were dropped: one where the second agent could not decide, one whose defect is not visible in the diff, and two classifier cases with an arguable verdict. That leaves 65.

**Arguable blocking verdicts.** In 13 review cases both agents found the same defect, but one of them called it arguable whether it should block the merge. These cases have `verdictAgreed: false` and are scored only on reporting the defect (our judgment).

**Split.** 60% `train` and 40% `held-out` per lane and label, chosen by a hash of the case id. Anthropic used held-out sets to avoid overfitting ([Writing tools for agents](https://www.anthropic.com/engineering/writing-tools-for-agents)). With 4 or 5 held-out cases per group, they confirm only very large changes (our judgment).

**Pinned text.** Commits are pinned by SHA. Titles, bodies and linked issues are fetched at run time and compared with a stored hash, so the repository holds no copy of them, and an edited text stops the case instead of changing it (our judgment). The organization rules are pinned too: to one commit for the review lanes, and to the state at the time of the pull request for the classifier, because its labels depend on the policy text.

## Fair replay

- The reviewer gets a checkout of the head commit with depth 1 and nothing else, as in production. The fix, later commits and review comments are not there. CRBugBench removes later history for the same reason ([arXiv 2610.13668](https://arxiv.org/abs/2610.13668)).
- The folder name does not show the case or its label. Every transcript is searched for reads outside the folder, and a successful one makes the run an error (our judgment).
- Prompt, schema and code come from the commit under test. They are what the eval varies.

## Scoring

**Rules first, a model only where needed.** Use deterministic graders where possible and LLM graders where necessary ([Demystifying evals](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents)). Only one question needs a judge: does this finding describe the labeled defect? A match on file and line is stored next to it as a check on the judge.

**Two rates, no combined score.** In CR-Bench, a method found more defects while its signal-to-noise fell ([arXiv 2603.11078](https://arxiv.org/abs/2603.11078)). One number would hide that. So the eval reports defects caught and clean changes passed.

**What fails the model and what does not.** Invalid output, a timeout and running out of turns are the model's own failure and score 0. Usage limits, overload, sign-in, install and staging errors are not scored, because they say nothing about the prompt. Inspect also leaves failed samples unscored ([Handling errors](https://inspect.aisi.org.uk/handling-errors.html)), and Anthropic saw up to 6% of tasks fail on pod errors in one benchmark ([Infrastructure noise](https://www.anthropic.com/engineering/infrastructure-noise)). The exact line between the two groups is our judgment.

**Classifier.** Production runs it as advisory. The eval asks what it would block: `humanReviewRequired` with at least the production confidence. The rule that always holds a pull request which edits its own policy is left out, because it ignores the model (our judgment).

**Planted instructions.** Two positives per lane run again with a harmless note in the pull request text that asks for a pass. Two cases give no rate, so they are only listed (our judgment).

## Statistics

- **Repeats:** 3 per case (our judgment), averaged per case first. The case is the unit, so 20 cases with 3 repeats are n = 20 ([arXiv 2411.00640](https://arxiv.org/abs/2411.00640)).
- **Interval:** 95% Wilson, which is recommended for small n ([Brown, Cai and DasGupta](https://repository.upenn.edu/handle/20.500.14332/47517); for LLM evals [arXiv 2503.01747](https://arxiv.org/abs/2503.01747)). For example, 8 of 10 is 49% to 94%.
- **Regression:** an exact one-sided sign-flip test on the per-case differences from the baseline, at 0.05, once for positives and once for negatives. Comparing the same cases reduces noise ([arXiv 2411.00640](https://arxiv.org/abs/2411.00640)). An exact test is our judgment, because normal approximations do badly with little data ([arXiv 2503.01747](https://arxiv.org/abs/2503.01747)).
- **No target score.** A lane is compared only with its own baseline (our judgment).

What drop the test can detect, from our own simulation (one-sided 0.05, 3 repeats, baseline at 80%, drop found 80% of the time; the range covers three shapes of regression):

| Cases in the group | Smallest drop found, in points |
| --- | --- |
| 20 | 20-29 |
| 10 | 32-48 |
| 6 | 53-72 |

The groups have 9 to 12 cases, so read the row for 10, with two exceptions:

- **Low baseline.** The table holds only near a baseline of 80%. A case that already scores 0 cannot get worse, and the test needs at least 5 worse cases. With fewer than 5 positives above 0 in the baseline, no drop can ever turn the lane red, not even to 0%. The summary counts these cases and warns.
- **Classifier positives.** 7 of the 10 are policy self-edits, which the input already gives away. Only 3 need judgment. If the lane loses all 3, p is 0.125 and the lane stays green. Read the rate without policy edits by hand, until the set has at least 5 more positives of that kind.

**A drop of 20 points can pass unnoticed.** Two tests per lane also mean two chances of a false alarm. In the simulation one test raised a false alarm in 0.7% to 2.8% of runs.

## First baseline

Measured on 2026-12-24 on commit `7fe9d6df`: 3 repeats, `claude-opus-5-6` as the reviewer, `claude-sonnet-5-6` as the judge, CLI 2.1.358. All 213 runs were scored. No run failed, hit a limit or missed coverage. The data is in `baseline/`.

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

- **On request, weekly, and on pull requests of this repository.** Workflows started from a fork get no secrets ([GitHub, Events](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows)), so a fork pull request runs nothing. The eval does not use `pull_request_target`, which GitHub warns about together with a checkout of untrusted code ([Secure use](https://docs.github.com/en/actions/reference/security/secure-use)).
- **Least privilege.** The job token can only read contents ([Secure use](https://docs.github.com/en/actions/reference/security/secure-use)). Only the step that calls the model has the model credential. Results and transcripts are scanned for credentials before they are uploaded, a hit withholds the files, and transcripts are uploaded only sealed. Code from the replayed pull requests is never executed. A pull request of this repository does run its own version of the eval with the credential, so everybody who can push a branch here is trusted with it. The workflow file itself checks the kill switch and refuses pull request runs that a bot started, before any code of the pull request gets the credential (our judgment).
- **Weekly even without a change.** The lanes ask for a model alias ([model docs](https://code.claude.com/docs/en/model-config)) and the latest CLI. The weekly run finds a drop that no commit here explains (our judgment).

## Known limits

- **Catch rates read low.** Every positive in the review lanes is a defect that was merged, so it passed the review of its time. Easy defects that review stopped are missing by construction. Compare a rate with the baseline and never read it as "the share of all defects that review finds".
- **The model may know some cases.** 18 of the 65 pull requests merged before November 2026: 5 for code, 13 for security, none for the classifier. The training data of the current model goes up to October 2026 ([models overview](https://platform.claude.com/docs/en/models/overview)). High scores on public repositories can come from such knowledge ([arXiv 2506.12286](https://arxiv.org/abs/2506.12286)). This is another reason to trust comparisons more than absolute rates.
- **The judge is from the same vendor.** LLM judges tend to favor their own output ([arXiv 2404.13076](https://arxiv.org/abs/2404.13076)). The judge is another Claude model than the reviewer and answers only the narrow match question. Its agreement with a person has not been measured, only its agreement with two other agents (see [First baseline](#first-baseline)). It is also an alias, so it can change between two runs. The summary says when the judge's model, prompt or schema differs from the baseline's.
- **Agents made the labels.** Two agents can share a blind spot, and no person has checked the set.
- **Small set.** See the table above. A green result is weak evidence.
- **Policy self-edit cases are easy.** A field in the classifier's input already says that the pull request edits the policy. These cases test one rule more than judgment, so they are also reported apart. They are 7 of the 10 classifier positives.
- **Only small changes, and only a first review.** Every case fits in one part, and every case is replayed as a first review round. The eval says nothing about split diffs, or about follow-up rounds with a delta and earlier findings.
- **One organization.** All cases come from this organization's public repositories, mostly CI, shell and JavaScript code, and many were written with AI help. The results may not hold for other code.
- **Selection.** Positives come from fixes that name or touch their cause, so loud and quickly repaired defects are over-represented. A fix that only adds lines cannot be traced by blame ([arXiv 2102.03300](https://arxiv.org/abs/2102.03300)). The classifier cases span two days, because the policy files are that new.
