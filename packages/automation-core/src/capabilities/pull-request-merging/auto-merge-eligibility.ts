import type {
  CheckRunIR,
  PrSnapshotIR,
  ResolvedAutomationConfig,
} from "#shared/kernel/index.ts";
import { hasHumanHoldLabel } from "#shared/work-tracking/index.ts";

export type PullRequestMergeMethod = "SQUASH" | "MERGE" | "REBASE";

export interface AutoMergeEligibilityInput {
  readonly snapshot: PrSnapshotIR;
  readonly labels?: readonly string[];
  readonly cleanVerdictOnHeadSha?: boolean;
  readonly requireCleanVerdict?: boolean;
  readonly preferredMergeMethod?: PullRequestMergeMethod;
  readonly config?: ResolvedAutomationConfig;
}

export interface AutoMergeEligibilityResult {
  readonly eligible: boolean;
  readonly mergeMethod: PullRequestMergeMethod;
  readonly blockingReasons: readonly string[];
  readonly pendingCheckNames: readonly string[];
  readonly failingCheckNames: readonly string[];
}

function isPassingCheckState(state: CheckRunIR["state"]): boolean {
  return state === "SUCCESS" || state === "SKIPPED" || state === "NEUTRAL";
}

function checkGatePreconditions(
  input: AutoMergeEligibilityInput,
  reasons: string[],
): void {
  const { snapshot } = input;
  if (snapshot.state !== "OPEN") {
    reasons.push(`Pull request state is ${snapshot.state}`);
  }
  if (snapshot.isDraft) {
    reasons.push("Pull request is still a draft");
  }
  if (snapshot.mergeable === "CONFLICTING") {
    reasons.push("Pull request has merge conflicts");
  } else if (snapshot.mergeable === "UNKNOWN") {
    reasons.push("GitHub mergeability calculation pending");
  }
  if (snapshot.ownerGatePending) {
    reasons.push("Owner approval gate pending");
  }
  if (snapshot.reviewDecision === "CHANGES_REQUESTED") {
    reasons.push("Reviewer requested changes");
  } else if (snapshot.reviewDecision === "REVIEW_REQUIRED") {
    reasons.push("Required repository review pending");
  }
  if (hasHumanHoldLabel(input.labels ?? [])) {
    reasons.push("Human-hold label present on pull request");
  }
}

/**
 * Purely evaluate whether a PR satisfies all deterministic merge gates (state,
 * mergeability, unresolved threads, checks, owner/review gates, and AI verdict).
 */
export function evaluateAutoMergeEligibility(
  input: AutoMergeEligibilityInput,
): AutoMergeEligibilityResult {
  const blockingReasons: string[] = [];
  checkGatePreconditions(input, blockingReasons);

  if (input.snapshot.unresolvedThreads.length > 0) {
    blockingReasons.push(
      `${input.snapshot.unresolvedThreads.length} unresolved review thread(s) remain`,
    );
  }
  if ((input.requireCleanVerdict ?? true) && !input.cleanVerdictOnHeadSha) {
    blockingReasons.push("Clean review verdict on HEAD SHA missing");
  }

  const pendingCheckNames: string[] = [];
  const failingCheckNames: string[] = [];
  for (const check of input.snapshot.checks) {
    if (check.state === "PENDING") {
      pendingCheckNames.push(check.name);
    } else if (!isPassingCheckState(check.state)) {
      failingCheckNames.push(check.name);
    }
  }
  if (pendingCheckNames.length > 0) {
    blockingReasons.push(`Pending checks: ${pendingCheckNames.join(", ")}`);
  }
  if (failingCheckNames.length > 0) {
    blockingReasons.push(`Failing checks: ${failingCheckNames.join(", ")}`);
  }

  return {
    eligible: blockingReasons.length === 0,
    mergeMethod: input.preferredMergeMethod ?? "SQUASH",
    blockingReasons,
    pendingCheckNames,
    failingCheckNames,
  };
}
