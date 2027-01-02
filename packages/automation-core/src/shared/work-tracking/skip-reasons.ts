import { RUN_IMPLEMENT_LABEL } from "./command-labels.ts";
import { PR_LABELS } from "./pr-label-policy.ts";

export type SkipReason =
  | { readonly kind: "waits" }
  | { readonly kind: "stopped"; readonly why: string; readonly nextStep: string };

const WAITS = Object.freeze({ kind: "waits" });
const stopped = (why: string, nextStep: string) =>
  Object.freeze({ kind: "stopped", why, nextStep });

export const SKIP_REASONS = Object.freeze({
  "active-cooldown": WAITS,
  "active-open-pr": WAITS,
  "already-claimed": WAITS,
  "blocked-by-dependency": WAITS,
  "changes-unread": WAITS,
  "conwip-ceiling-reached": WAITS,
  "no-free-slot": WAITS,
  "parent-has-open-sub-issues": WAITS,
  "unread-comments": WAITS,
  "blocked-label": stopped(
    "This issue has a label that says it is blocked, but it names no open issue that blocks it.",
    "If nothing blocks it any more, remove the label `blocked` or `status:blocked`.",
  ),
  "branch-without-pull-request": stopped(
    "A branch without a pull request is linked to this issue, so somebody may already work on it.",
    'Continue on that branch and open its pull request, or remove the branch from "Development" on this issue.',
  ),
  "failure-circuit-breaker": stopped(
    "Earlier builds of this issue failed as often as one order allows, or used up all their turns.",
    "Read the comments about the failed builds and remove the cause. If one build is too small for the work, split the work into smaller issues.",
  ),
  "held-for-person": stopped(
    "Someone outside the trusted accounts wrote this issue, and no person on the list of trusted accounts has ordered the build of its current text.",
    "Read the issue. If it may be built, a person on that list orders it again.",
  ),
  "human-hold": stopped(
    "This issue has a label that holds it for a person.",
    `Settle what the hold is for, then remove the label that holds it, for example \`${PR_LABELS.NEEDS_HUMAN}\` or \`${PR_LABELS.DO_NOT_MERGE}\`.`,
  ),
  "item-closed": stopped("This issue is closed.", "Reopen the issue if it still has to be built."),
  "missing-ready-status": stopped(
    "This issue is not marked as ready.",
    `Order the build with the label \`${RUN_IMPLEMENT_LABEL}\`.`,
  ),
  "size-exceeds-cap": stopped(
    "This issue has the size `large`, and an issue of that size is not built automatically.",
    "Split it into smaller issues and order those. If the size is wrong, change it to `medium` or `small`.",
  ),
  "untrusted-order": stopped(
    `Neither a person on the list of trusted accounts nor our own GitHub App was the last to add the label \`${RUN_IMPLEMENT_LABEL}\`.`,
    "A person on that list orders the build again.",
  ),
} as const satisfies Readonly<Record<string, SkipReason>>);

export type SkipReasonCode = keyof typeof SKIP_REASONS;
