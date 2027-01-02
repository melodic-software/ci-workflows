import { isDependencyBotPullRequest } from "#shared/code-hosting/index.ts";
import { asWorkItemId, type WorkItemId } from "#shared/kernel/index.ts";
import { extractClosedIssueIds } from "#shared/presentation/index.ts";

export interface ClaimingPullRequest {
  readonly body?: string | undefined;
  readonly headRef?: string | undefined;
  readonly authorLogin?: string | undefined;
  readonly title?: string | undefined;
  readonly workItemIds?: readonly string[] | undefined;
}

const ISSUE_BRANCH_PATTERN = /(?:^|\/)issue-(\d+)\b/iu;

function claimText(pr: ClaimingPullRequest, headRef: string): string {
  return isDependencyBotPullRequest({ headRefName: headRef, authorLogin: pr.authorLogin })
    ? ""
    : `${pr.title ?? ""}\n${pr.body ?? ""}`;
}

export function resolveClaimedWorkItemIds(
  openPullRequests: readonly ClaimingPullRequest[],
  activeWork: readonly { readonly issueNumber: number }[],
  repository?: string,
): ReadonlySet<WorkItemId> {
  const claimedIds = new Set<WorkItemId>();
  for (const pr of openPullRequests) {
    const headRef = pr.headRef ?? "";
    const issueMatch = ISSUE_BRANCH_PATTERN.exec(headRef);
    if (issueMatch?.[1]) {
      claimedIds.add(asWorkItemId(issueMatch[1]));
    }
    const closedIds = extractClosedIssueIds(claimText(pr, headRef), repository);
    for (const id of [...closedIds, ...(pr.workItemIds ?? [])]) {
      claimedIds.add(asWorkItemId(id));
    }
  }
  for (const { issueNumber } of activeWork) {
    if (issueNumber > 0) claimedIds.add(asWorkItemId(String(issueNumber)));
  }
  return claimedIds;
}
