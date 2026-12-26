# AI Review Status Capability

Pure vertical slice that decides whether and how to publish the required `AI Review` commit status (default context `"AI Review"`) onto a pull request head commit or merge-queue commit (`merge_group`), then dispatches publication through an injected `CommitStatusPublisher` port.

## Architectural Guarantees

- **Zero I/O inside `automation-core`:** All network/GitHub REST API calls live in thin adapters (such as `.github/actions/publish-ai-review-status/github-publisher.mjs`) implementing `CommitStatusPublisher`.
- **No sibling capability imports:** Imports shared contracts (`RiskPolicyTier`, `OwnerReleaseVerification`) strictly from `#shared/kernel/*`.
- **Fail-closed defaults:** Untrusted forks/authors skip publication (leaving the required check unmet for non-owners); unverified exempt bots, unexplained stage skips, retargeted PRs, critical-path outages, and `hold-critical` outcomes never publish `success` without a valid SHA-bound owner release.

## Covered Edge Cases

1. Per-stage verdict inspection (`code`, `security`, `spec`) distinguishing intentional skips from unexpected/error skips.
2. `hold-critical` (`failure` until SHA-bound owner release on the same SHA) vs `allow-with-digest` (`success` with async digest note).
3. Strict exempt-bot verification (`exemptBotVerified === true` only; never raw login matching).
4. Dependabot low-risk auto-skip, switch-off, and daily review quota cap (fail-open non-critical, fail-closed critical).
5. Retargeted PR base-branch mismatch (`reviewedBaseRef !== currentBaseRef`).
6. Single-stage manual review guard and idempotent retry when a prior status post failed.
7. Draft PR handling and head-SHA superseding (unblock lane / ready-for-review transitions).
8. Forks and untrusted authors (`action: "skip"` with explicit audit note).
9. Merge queue (`merge_group`) verified status propagation onto `mergeGroup.headSha`.
10. Service outage, usage-limit, and kill-switch degradation (fail-open non-critical, fail-closed critical).
