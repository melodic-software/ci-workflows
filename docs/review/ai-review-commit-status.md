# Required `AI Review` Commit Status (Option B)

Architecture and rollout guide for publishing a required `AI Review` commit status on pull request head commits and merge-queue commits (`melodic-software/ci-workflows#2173`).

## Architecture

- **Pure decision slice:** `packages/automation-core/src/capabilities/ai-review-status/` evaluates all review stage verdicts, merge-risk tiers, exemptions, degradation policies, and merge-queue propagation with zero I/O and zero cross-capability imports.
- **Port & adapter:** Status publication is inverted behind the `CommitStatusPublisher` port (`publishAiReviewStatus`). The thin GitHub Actions adapter lives in `.github/actions/publish-ai-review-status/` and posts commit statuses via the GitHub REST Statuses API (`POST /repos/{owner}/{repo}/statuses/{sha}`).
- **Configurable defaults:** Context name defaults to `AI Review`, max description length to `140`, Dependabot daily review cap to `30`, `hold-critical` state to `failure`, critical-path degradation to `fail-closed`, and non-critical degradation to `fail-open`.

## Edge-Case Matrix

| Case | Behavior | Status Published |
| --- | --- | --- |
| Skipped stage | Evaluates `code`, `security`, and `spec` individually (never relies only on `pipelineOutcome`). Intentional skips (`intentional-policy`, `stage-disabled`) pass; unexpected/error/missing skips fail closed. | `success` (intentional) / `failure` (unexpected) |
| `hold` outcome (`hold-critical` vs `allow-with-digest`) | `hold-critical` publishes `failure` (and holds again if re-reviewed without a release). An owner can clear a risk hold for the exact `headSha`. Review escalations also require the evidence below. `allow-with-digest` publishes `success` with digest note. | `failure` (`hold-critical`) / `success` (released or `allow-with-digest`) |
| Exempt bots | Publishes `success` only when `exemptBotVerified === true` (strict verification). Raw login matches without verification fail closed. | `success` (verified) / `failure` (unverified) |
| Dependabot | Verified low-risk auto-skip publishes `success` on non-critical paths. Switch-off and daily 30-review limit fail open (`success`) on non-critical paths and fail closed (`failure`) on critical/security-sensitive paths unless owner-released. Unverified commits always fail closed. | `success` / `failure` |
| Retargeted PR | Base-branch mismatch (`reviewedBaseRef !== currentBaseRef`) or retarget without review blocks merge and requires a fresh review. | `pending` (configurable to `failure`) |
| Already reviewed | Partial single-stage manual reviews (`code-review`, `security-review`, `spec-verify`) skip publication so they never overwrite or satisfy the full required `AI Review` status. Idempotent retries after a failed or missing prior status post succeed cleanly on the same `headSha`. | `skip` (partial) / idempotent publish (retry) |
| Drafts made ready & unblock lane (`standards#1760`) | Draft PRs skip publication by default (or emit `pending` when configured) so they never lock a stale `success`. Superseded commits skip publication; new commits pushed by the unblock lane evaluate fresh on their new `headSha`. | `skip` (draft/superseded) / fresh evaluation on new SHA |
| Forks & untrusted authors | Never publishes `success` (returns `action: "skip"` with an explicit audit reason). With `AI Review` required by branch rules, only a repository owner with bypass authority can merge fork or untrusted-author PRs. | None (`skip`) |
| Merge queue (`merge_group`) | Repeats/propagates the verified PR head status onto `mergeGroup.headSha` after verifying `verifiedPrHeadSha === headSha`. Fails closed on SHA mismatch and never upgrades a failing PR status. | Propagated state on `mergeGroup.headSha` |
| Outage / usage-limit / kill-switch (`#2207`) | Non-critical paths (`allow` / `allow-with-digest`) fail open (`success` with degraded description). Critical/security-sensitive paths (`hold-critical` / `securitySensitive: true`) fail closed (`failure`) unless cleared by a valid SHA-bound owner release. Real stage failures are never masked by degradation. | `success` (non-critical) / `failure` (critical) |

## Releasing a review escalation

If the hold comment offers to release a code or security escalation, read the whole
review in the linked run’s `automation-review-nonpass-state-*` artifact. The comment
can shorten or count findings.
To accept all findings, comment `/release-hold <sha>` with the full head SHA and remove
`needs-human`. The workflow checks the receipt again before publishing the pass.

Replay requires the same repository, pull request, head, merge-base tree, trusted run
and attempt, review content and displayed comment. The base tip and policy digest can
change. Clean cached partitions and a docs-only security skip count. A release cannot
answer a Dependabot review, `fail`, `changes-requested`, incomplete coverage or an
unfinished security review.

A review that a person dispatched cannot be released: remove `needs-human` to start
one that can. If the file or commit list is incomplete, the head criteria are
unreadable, the base branch was changed or the pull request edits the review
workflow, review the change by hand or open a new pull request from a new branch.

The workflow runs a normal review for rule holds and whenever proof is missing or
differs. A verified release still clears the rule hold. A security escalation with
only warnings always counts as an advisory pass. A new code escalation or a
security escalation with an error or critical finding still holds.
If proof changes after the jobs were skipped, remove `needs-human` to start a new
review on the same commit.

## Open Pull Requests at Switch-On

When a repository activates the `AI Review` required-check branch rule, any pull request already open before activation will have no `AI Review` commit status on its current head SHA. Those pull requests require either:

1. A new push to the pull request branch (which triggers checks and then the review workflow), or
2. A manual review dispatch (`workflow_dispatch`) targeting the pull request number and head SHA.

## Rollout Plan (Steps 1–6)

1. **`ci-workflows` (this PR):** Ship the standalone `ai-review-status` capability and `.github/actions/publish-ai-review-status` action with unit and contract tests. Nothing invokes it yet.
2. **Sandbox trial (`pr-pipeline-sandbox`):** Mark the review caller locally owned first so standards sync does not overwrite it. Wire `publish-ai-review-status` and verify:
   - A failed or missing `AI Review` status stops a merge, and a subsequent passing review releases it.
   - **Token / App identity boundary:** A status posted with `GITHUB_TOKEN` shares the GitHub Actions app identity with every workflow in the repository, so a same-repo PR adding a `pull_request` workflow with `statuses: write` could forge `AI Review: success` on its own head commit. Before activating the required-check rule in production, publish `AI Review` with a dedicated GitHub App token minted outside PR-triggered workflows and pin the branch ruleset required check to that dedicated App (or enforce a ruleset blocking unreviewed workflow edits that grant `statuses: write`).
   - **Base-branch / SHA-reuse precondition:** Commit statuses bind to a commit SHA rather than a pull request or base branch. Before activating the required check, ensure callers pass both `currentBaseRef` and `reviewedBaseRef`, publish `success` only for reviews targeting the protected base branch, and run the action on `pull_request` `edited` (base branch changes) and newly opened PRs that reuse an already-reviewed SHA.
3. **Infrastructure repository:** Add a per-repository switch and the required `AI Review` status check rule. Enable on `pr-pipeline-sandbox` in `Evaluate` mode first, then `Active`.
4. **Shared caller (`standards`):** Wire `publish-ai-review-status` into the shared review caller and measure at least 60 reviewed pull requests in `Evaluate` mode. A human judges every hold; acceptance bar is at most 3 false holds in 60 good pull requests.
5. **`ci-workflows` caller:** Because `ci-workflows` owns its review caller, wire `publish-ai-review-status` and the updated trigger in `ci-workflows` before activating its branch rule.
6. **Per-repository activation (`claude-code-plugins` last):** Update each repository's decision record before activating the rule. For `claude-code-plugins`, publish the new `AI Review` status alongside the existing `CI Status` gate, activate the branch rule, remove the old gate steps, and only then switch the trigger.
