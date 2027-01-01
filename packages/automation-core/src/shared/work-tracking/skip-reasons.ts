import { RUN_IMPLEMENT_LABEL } from "./command-labels.ts";
import { PR_LABELS } from "./pr-label-policy.ts";

export type SkipReason =
  | { readonly kind: "waits" }
  | { readonly kind: "stopped"; readonly why: string; readonly nextStep: string };

export const STATUS_FIELD_PLACEHOLDER = "{status-field}";

const WAITS = Object.freeze({ kind: "waits" });
const stopped = (why: string, nextStep: string) =>
  Object.freeze({ kind: "stopped", why, nextStep });

export const SKIP_REASONS = Object.freeze({
  "active-cooldown": WAITS,
  "active-open-pr": WAITS,
  "already-claimed": WAITS,
  "blocked-by-dependency": WAITS,
  "changes-unread": WAITS,
  "conwip-above-low-water": WAITS,
  "conwip-ceiling-reached": WAITS,
  "no-free-slot": WAITS,
  "parent-has-open-sub-issues": WAITS,
  "unread-comments": WAITS,
  "admission-disabled": stopped(
    "The configuration of this repository switches automatic builds off.",
    "Set `workAdmission.enabled` to `true` in `automation.json`.",
  ),
  "blocked-label": stopped(
    "This issue has a label that says it is blocked, but it names no open issue that blocks it.",
    "If nothing blocks it any more, remove the label `blocked` or `status:blocked`.",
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
    `Set \`${STATUS_FIELD_PLACEHOLDER}\` to \`agent-ready\`.`,
  ),
  "outside-target-scope": stopped(
    "This issue is outside the targets or the scope that this run may build.",
    "Give the issue a target or a scope that the run covers.",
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
export const SKIP_REASON_CODES = Object.freeze(Object.keys(SKIP_REASONS) as SkipReasonCode[]);
