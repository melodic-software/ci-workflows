import {
  computeWorkItemBodySha256,
  type WorkItemSnapshot,
} from "#shared/work-tracking/index.ts";

export interface OpenWorkPullRequestRef {
  readonly number: number;
  readonly title: string;
  readonly headRefName: string;
  readonly linkedWorkItemIds?: readonly string[];
  readonly isDraft?: boolean;
}

export interface WorkTriageDeduplicationInput {
  readonly workItem: WorkItemSnapshot;
  readonly openPullRequests: readonly OpenWorkPullRequestRef[];
  readonly lastTriagedBodySha?: string;
}

export interface WorkTriageDeduplicationResult {
  readonly skipTriage: boolean;
  readonly reason:
    | "body-unchanged"
    | "active-open-pr"
    | "work-item-closed"
    | "none";
  readonly bodySha256: string;
  readonly matchingPrNumbers: readonly number[];
}

function prMentionsWorkItem(
  pr: OpenWorkPullRequestRef,
  workItemId: string,
  workItemNumber: number | undefined,
): boolean {
  if (pr.linkedWorkItemIds?.includes(workItemId)) {
    return true;
  }
  if (workItemNumber === undefined) {
    return false;
  }
  const refPattern = new RegExp(`(?:^|\\D)#?${workItemNumber}(?:\\D|$)`);
  return (
    refPattern.test(pr.headRefName) ||
    new RegExp(`#${workItemNumber}(?:\\D|$)`).test(pr.title)
  );
}

/**
 * Evaluate whether automated work triage should be skipped due to a closed item,
 * an unchanged body SHA, or an already active pull request linked to the WorkItemId.
 */
export function evaluateWorkTriageDeduplication(
  input: WorkTriageDeduplicationInput,
): WorkTriageDeduplicationResult {
  const bodySha256 = computeWorkItemBodySha256(input.workItem.body);
  const matchingPrNumbers = input.openPullRequests
    .filter((pr) =>
      prMentionsWorkItem(pr, input.workItem.id, input.workItem.number),
    )
    .map((pr) => pr.number);

  if (input.workItem.state === "closed") {
    return {
      skipTriage: true,
      reason: "work-item-closed",
      bodySha256,
      matchingPrNumbers,
    };
  }
  if (matchingPrNumbers.length > 0) {
    return {
      skipTriage: true,
      reason: "active-open-pr",
      bodySha256,
      matchingPrNumbers,
    };
  }
  if (
    input.lastTriagedBodySha !== undefined &&
    input.lastTriagedBodySha === bodySha256
  ) {
    return {
      skipTriage: true,
      reason: "body-unchanged",
      bodySha256,
      matchingPrNumbers,
    };
  }
  return {
    skipTriage: false,
    reason: "none",
    bodySha256,
    matchingPrNumbers,
  };
}
