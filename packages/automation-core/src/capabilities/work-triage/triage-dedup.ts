import { extractClosedIssueIds } from "#shared/presentation/index.ts";
import { computeWorkItemBodySha256, type WorkItemSnapshot } from "#shared/work-tracking/index.ts";

export interface OpenWorkPullRequestRef {
  readonly number: number;
  readonly title: string;
  readonly headRefName: string;
  readonly body?: string;
  readonly linkedWorkItemIds?: readonly string[];
  readonly isDraft?: boolean;
}

export interface WorkTriageDeduplicationInput {
  readonly workItem: WorkItemSnapshot;
  readonly openPullRequests: readonly OpenWorkPullRequestRef[];
  readonly triagedAt?: string;
  readonly changedAt?: string;
  readonly isAnswerAwaited?: boolean;
  readonly repository?: string;
}

export interface WorkTriageDeduplicationResult {
  readonly skipTriage: boolean;
  readonly reason: "content-unchanged" | "active-open-pr" | "work-item-closed" | "none";
  readonly bodySha256: string;
  readonly matchingPrNumbers: readonly number[];
  readonly wasReady: boolean;
}

const INVESTIGATION_LABELS = new Set([
  "needs-exploration",
  "needs-research",
  "explored",
  "researched",
]);

function isContentUnchanged({ triagedAt, changedAt }: WorkTriageDeduplicationInput): boolean {
  return Boolean(triagedAt) && !(Date.parse(changedAt ?? "") > Date.parse(triagedAt ?? ""));
}

function waitsForNobody({ workItem, isAnswerAwaited }: WorkTriageDeduplicationInput): boolean {
  return (
    isAnswerAwaited !== true &&
    workItem.issueTypeName?.trim().toLowerCase() !== "feature" &&
    !workItem.labels.some((label) => INVESTIGATION_LABELS.has(label.toLowerCase()))
  );
}

function prMentionsWorkItem(
  pr: OpenWorkPullRequestRef,
  workItemId: string,
  workItemNumber: number | undefined,
  repository?: string,
): boolean {
  if (pr.linkedWorkItemIds?.includes(workItemId)) {
    return true;
  }
  if (workItemNumber === undefined) {
    return false;
  }
  const branchWorkRef = new RegExp(
    `(?:^|/)(?:issue|item)-${workItemNumber}(?:[^0-9]|$)|#${workItemNumber}(?:[^0-9]|$)`,
    "iu",
  );
  const titleIssueRef = new RegExp(`#${workItemNumber}(?:[^0-9]|$)`, "u");
  if (branchWorkRef.test(pr.headRefName) || titleIssueRef.test(pr.title)) {
    return true;
  }
  if (typeof pr.body === "string" && pr.body.trim() !== "") {
    return extractClosedIssueIds(pr.body, repository).includes(String(workItemNumber));
  }
  return false;
}

export function evaluateWorkTriageDeduplication(
  input: WorkTriageDeduplicationInput,
): WorkTriageDeduplicationResult {
  const bodySha256 = computeWorkItemBodySha256(input.workItem.body);
  const matchingPrNumbers = input.openPullRequests
    .filter((pr) =>
      prMentionsWorkItem(pr, input.workItem.id, input.workItem.number, input.repository),
    )
    .map((pr) => pr.number);

  const reason =
    input.workItem.state === "closed"
      ? "work-item-closed"
      : matchingPrNumbers.length > 0
        ? "active-open-pr"
        : isContentUnchanged(input)
          ? "content-unchanged"
          : "none";
  return {
    skipTriage: reason !== "none",
    reason,
    bodySha256,
    matchingPrNumbers,
    wasReady: reason === "content-unchanged" && waitsForNobody(input),
  };
}
