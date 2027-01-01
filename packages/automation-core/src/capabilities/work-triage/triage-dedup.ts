import { computeWorkItemBodySha256, type WorkItemSnapshot } from "#shared/work-tracking/index.ts";

export interface WorkTriageDeduplicationInput {
  readonly workItem: WorkItemSnapshot;
  readonly linkedPullRequestNumbers: readonly number[];
  readonly lastTriagedBodySha?: string;
}

export interface WorkTriageDeduplicationResult {
  readonly skipTriage: boolean;
  readonly reason: "body-unchanged" | "active-open-pr" | "work-item-closed" | "none";
  readonly bodySha256: string;
  readonly matchingPrNumbers: readonly number[];
}

export function evaluateWorkTriageDeduplication(
  input: WorkTriageDeduplicationInput,
): WorkTriageDeduplicationResult {
  const bodySha256 = computeWorkItemBodySha256(input.workItem.body);
  const matchingPrNumbers = input.linkedPullRequestNumbers;

  const reason =
    input.workItem.state === "closed"
      ? "work-item-closed"
      : matchingPrNumbers.length > 0
        ? "active-open-pr"
        : input.lastTriagedBodySha === bodySha256
          ? "body-unchanged"
          : "none";
  return { skipTriage: reason !== "none", reason, bodySha256, matchingPrNumbers };
}
