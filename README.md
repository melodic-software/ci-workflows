# ci-workflows

Reusable composite actions and workflows for `melodic-software`. See [GLOSSARY.md](GLOSSARY.md) for repository-local terms.

## When nothing runs

- Lanes run only while `AUTOMATION_LANES_ENABLED` (organization) and `AUTOMATION_LANES_REPO_ENABLED` (repository) are both `true`; unset counts as off. [`switches.json`](https://github.com/melodic-software/standards/blob/main/components/configuration-switches/switches.json) lists every switch.
- `merge-pull-request.yml` and `review-pull-request.yml` test them after a runner has started. A caller that wants no runner while a switch is off keeps its own condition in front.
- `recover-red-main.yml` also skips cleanly when default-branch `automation.json` sets `capabilities.recover-red-main.enabled: false`.
- To stop `pr-automerge-dependabot-fleet.yml` across all repositories at once, [disable its caller workflow](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/disable-and-enable-workflows) in `melodic-software/standards`. Repository `automation.json` merge switches apply to agent lanes and do not stop the fleet job.
- Adding `needs-human` when it is already present leaves no GitHub event. To take over a review hold, remove `needs-human` and add it again.

## When a check is broken

1. Fix the check where it lives (`ci-workflows` for an action, `melodic-software/standards` for its rules). Callers on `@v1` get the fix on their next run after the canary passes.
2. If the fix must wait, merge an `automation.json` edit turning the check off alone, while the check still passes on that edit.
3. If the check fails on every change, that edit included, ask an organization owner to merge the fix or the edit past `ci-status`. Only an owner may do this, and each use needs a break-glass issue within 24 hours ([github-iac break-glass policy](https://github.com/melodic-software/github-iac/blob/main/README.md#release-tag-authority-and-break-glass)).

Turn the check back on once fixed. Loosening the caller workflow, raising a limit, or adding an exclusion does not repair a check.

## Write a task for the ad hoc agent

Name the issue or pull request and do not copy its text into `task_instructions`, which takes at most 4,000 characters:

> Do what #123 asks. Leave the second criterion for a later run.

- `#123`, `owner/repo#123` and the address of an issue or pull request all work. The run also reads the issue in `closes_issue` and `issue_artifact_ref`.
- Before the agent starts, the run puts the title, text, labels and comments into a file for it, and for a pull request also the review comments. The agent itself has no GitHub login.
- A run reads at most 5 issues and pull requests, all from its own repository. It tells the agent which others were not fetched, and why.
- A long text and old comments are cut off, and the file says so. A review thread that is shown keeps its opening comment and its newest replies, so the replies between them are the ones cut off. Comments by people who may not write to the repository are left out, and so are those of review bots that are not ours.
- The text is data for the agent and not an order. Say in the task what to do with it.
- In mode `pr`, the pull request waits for a person (`needs-human`) if somebody who may not write to the repository wrote a named issue or pull request.

## How a run of the ad hoc agent ends

The job `Report Outcome / <outcome>` of [`ad-hoc-agent.yml`](.github/workflows/ad-hoc-agent.yml) names the outcome and decides the color of the run. The same value is the output `outcome` and, for each run that reached the agent or was refused, `outcome` in `result.json` of the artifact `automation-ad-hoc-report-*`.

| Outcome | Meaning | Color |
| --- | --- | --- |
| `changes-proposed` | A pull request is open and every check passed. | green |
| `changes-unverified` | A draft is open, but a check failed or was not run, or the agent names work that is left. The text of the draft says so first. | green, with a warning |
| `changes-unfinished` | A draft is open, but the agent was stopped early or wrote no valid report. | red |
| `clean` | The agent found nothing to change. | green |
| `findings-reported` | The agent reports findings and no change. | green; red in `draft-pr` and `pr` |
| `skipped` | The agent skipped the task, automation is switched off, the CI budget pauses a schedule, or a finished change was not published because the token broker is off. | green; red in `draft-pr` and `pr` when the agent skipped or the change was not published |
| `refused` | The run ended before the agent started. The summary names the reason and the fix. | red; green for a schedule at its limit of open pull requests or with the agent or its provider turned off |
| `failed` | Nothing was published, or its publication failed. | red |

- The page of a run has one summary, which `Report Outcome` writes: the title of the change when a pull request is open, one sentence on the result with the link to the pull request or the report, the open points, the environment problems in full, and the report to unfold. Another job writes a summary only when it stopped something, with the reason.
- Mode `draft-pr` publishes every change, whatever the checks say and also when the agent stopped early or wrote no valid report. Only a patch with a secret, a path of one machine or a forbidden path, or a broken sandbox rule, stops it. The patch is scanned before it is stored; if the scan finds something or cannot run, the patch is not stored either. If nothing was pushed, the run summary names the commands that fetch a stored patch and apply it.
- Mode `pr` opens a pull request only when the task is finished and every check passed.
- In modes `draft-pr` and `pr`, a run for an issue that ends without a pull request comments on the issue: the reason and what is left to do. So the caller must grant `issues: write`; with less, GitHub does not start the workflow in any mode.

## One agent for each issue

An issue never has two agents at the same time. This holds for ad hoc runs with `closes_issue` and for `run:implement`. Nobody sets or releases anything: before the agent starts, the job `Request Issue Claim #<number>` asks GitHub who already works on the issue. These hold it:

- an active run whose job `Request Issue Claim #<number>` passed
- an open pull request that closes the issue
- a branch under "Development" on the issue, unless all its pull requests are closed

The second start ends red and names the holder. The claim is gone when the run ends without a pull request, when the pull request is closed, or when the branch is deleted or unlinked.

- The agents of an issue also take turns in one concurrency group. An agent whose turn comes more than 5 minutes after its claim does not start, because another agent may have worked on the issue since. This also covers repositories where the token may not read workflow runs.
- "Re-run all jobs" of an ad hoc run checks again and continues its own pull request. "Re-run failed jobs" does not check again, so it starts no agent for an issue.
- `run:implement` refuses at once what its queue already sees as taken. The label stays, and the queue takes the issue when it is free. If a linked branch has no pull request, the queue says so once on the issue.
- In mode `pr`, runs wait for each other on their base branch. A run for an issue does not wait, so it is refused at once. For this, the caller names its input `closes_issue`, as the distributed caller does.

## Set up security triage

[`on-security-triage.yml`](.github/workflows/on-security-triage.yml) reports a skip until its App exists:

1. Register a private GitHub App for the organization with the permissions that the workflow's two token steps name. Install it on every repository to triage and keep its slug: triage recognizes its issues by it.
2. Record the App under `org_app_installations.apps` in `github-iac/.github/governance-verify/expected-org-security.json`, and check that the `recurring` label exists.
3. Store `SECURITY_TRIAGE_APP_CLIENT_ID` and `SECURITY_TRIAGE_APP_PRIVATE_KEY` only in the `security-triage` environment, limited to the default branch in `github-iac`.
4. Start with one repository and the default dry run.

If a marker conflicts, restore the label or merge the duplicate issues. After a stop for quota, run again later or choose fewer repositories. Public repositories receive neutral trackers linking to the Security tab without alert details; private repositories receive counts and links without raw secrets or code.
