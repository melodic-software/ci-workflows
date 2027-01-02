import { isDependencyBotPullRequest } from "#shared/code-hosting/index.ts";
import { asWorkItemId, type WorkItemId } from "#shared/kernel/index.ts";
import { extractClosedIssueIds } from "#shared/presentation/index.ts";

export interface ClaimingPullRequest {
  readonly number: number;
  readonly body?: string | undefined;
  readonly headRef?: string | undefined;
  readonly authorLogin?: string | undefined;
  readonly title?: string | undefined;
  readonly workItemIds?: readonly string[] | undefined;
}

export interface ClaimingRun {
  readonly issueNumber: number;
  readonly runId: number;
}

export interface ClaimingBranch {
  readonly issueNumber: number;
  readonly name: string;
}

export type ClaimHolder =
  | { readonly kind: "pull-request"; readonly number: number }
  | { readonly kind: "run"; readonly runId: number }
  | { readonly kind: "branch"; readonly name: string };

const ISSUE_BRANCH_PATTERN = /(?:^|\/)issue-(\d+)\b/iu;

function claimText(pr: ClaimingPullRequest, headRef: string): string {
  return isDependencyBotPullRequest({ headRefName: headRef, authorLogin: pr.authorLogin })
    ? ""
    : `${pr.title ?? ""}\n${pr.body ?? ""}`;
}

export function resolveClaimedWorkItemIds(
  openPullRequests: readonly ClaimingPullRequest[],
  activeRuns: readonly ClaimingRun[],
  repository?: string,
  linkedBranches: readonly ClaimingBranch[] = [],
): ReadonlyMap<WorkItemId, ClaimHolder> {
  const claims = new Map<WorkItemId, ClaimHolder>();
  const claim = (id: string, holder: ClaimHolder): void => {
    const workItemId = asWorkItemId(id);
    if (!claims.has(workItemId)) claims.set(workItemId, holder);
  };
  for (const pr of openPullRequests) {
    const headRef = pr.headRef ?? "";
    const holder = { kind: "pull-request", number: pr.number } as const;
    const issueMatch = ISSUE_BRANCH_PATTERN.exec(headRef);
    if (issueMatch?.[1]) {
      claim(issueMatch[1], holder);
    }
    const closedIds = extractClosedIssueIds(claimText(pr, headRef), repository);
    for (const id of [...closedIds, ...(pr.workItemIds ?? [])]) {
      claim(id, holder);
    }
  }
  for (const { issueNumber, runId } of activeRuns) {
    if (issueNumber > 0) claim(String(issueNumber), { kind: "run", runId });
  }
  for (const { issueNumber, name } of linkedBranches) {
    claim(String(issueNumber), { kind: "branch", name });
  }
  return claims;
}
