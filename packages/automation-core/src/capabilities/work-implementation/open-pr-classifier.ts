import { asWorkItemId, type WorkItemId } from "#shared/kernel/index.ts";
import {
  containsNegatedClosingKeyword,
  extractClosingIssueNumbers,
  stripCodeFences,
  stripHtmlComments,
} from "#shared/presentation/index.ts";

export interface OpenWorkPullRequestInfo {
  readonly number: number;
  readonly headRefName: string;
  readonly body?: string;
  readonly authorLogin?: string;
  readonly authorType?: string;
  readonly slotId?: string;
  readonly workItemId?: WorkItemId;
  readonly isDraft?: boolean;
}

export interface WipClassificationResult {
  readonly activePrNumbers: readonly number[];
  readonly occupiedSlotIds: ReadonlySet<string>;
  readonly activeWorkItemIds: ReadonlySet<string>;
  readonly claimedWorkItemIds: ReadonlySet<string>;
  readonly autonomousWorkItemIds: ReadonlySet<string>;
  readonly unnamedAutonomousCount: number;
  readonly unnamedAutonomousWorkItemIds: ReadonlySet<string>;
}

const DEPENDENCY_BOT_LOGINS = new Set(["dependabot[bot]", "renovate[bot]"]);
const DEPENDENCY_BOT_BRANCH_PREFIXES = ["dependabot/", "renovate/"];

const NON_AUTOMATION_BOT_LOGINS = new Set([
  ...DEPENDENCY_BOT_LOGINS,
  "melodic-standards-sync[bot]",
  "release-please[bot]",
  "pre-commit-ci[bot]",
  "allcontributors[bot]",
  "codecov[bot]",
]);

const NON_AUTOMATION_BOT_BRANCH_PREFIXES = [
  ...DEPENDENCY_BOT_BRANCH_PREFIXES,
  "standards-sync/",
  "sync-standards/",
  "chore/standards-sync",
  "release-please--",
];

function extractSlotIdFromBranch(headRefName: string): string | undefined {
  const match = /(?:^|\/)(slot-\d+)(?:\/|-|$)/i.exec(headRefName);
  return match?.[1]?.toLowerCase();
}

function isDependencyBotPullRequest(pr: OpenWorkPullRequestInfo): boolean {
  const login = (pr.authorLogin ?? "").trim().toLowerCase();
  const branch = pr.headRefName.trim().toLowerCase();
  return (
    DEPENDENCY_BOT_LOGINS.has(login) ||
    DEPENDENCY_BOT_BRANCH_PREFIXES.some((prefix) => branch.startsWith(prefix))
  );
}

function isNonAutomationBotPullRequest(pr: OpenWorkPullRequestInfo): boolean {
  const login = (pr.authorLogin ?? "").trim().toLowerCase();
  const branch = pr.headRefName.trim().toLowerCase();
  return (
    NON_AUTOMATION_BOT_LOGINS.has(login) ||
    NON_AUTOMATION_BOT_BRANCH_PREFIXES.some((prefix) =>
      branch.startsWith(prefix),
    )
  );
}

function isAutonomousWorkPullRequest(pr: OpenWorkPullRequestInfo): boolean {
  if (isNonAutomationBotPullRequest(pr)) {
    return false;
  }
  if (
    (pr.slotId?.trim().length ?? 0) > 0 ||
    extractSlotIdFromBranch(pr.headRefName) !== undefined
  ) {
    return true;
  }
  const branch = pr.headRefName.trim().toLowerCase();
  if (branch.startsWith("automation/") || branch.startsWith("factory/")) {
    return true;
  }
  const login = (pr.authorLogin ?? "").trim().toLowerCase();
  return pr.authorType === "Bot" || login.endsWith("[bot]");
}

function extractWorkItemIdsFromBody(body: string): readonly string[] {
  const ids = new Set<string>();
  for (const ref of extractClosingIssueNumbers(body)) {
    const numMatch = /#(\d+)$/.exec(ref);
    if (numMatch?.[1]) {
      ids.add(numMatch[1]);
    }
  }
  const stripped = stripCodeFences(stripHtmlComments(body));
  for (const line of stripped.split(/\r?\n/)) {
    if (containsNegatedClosingKeyword(line)) {
      continue;
    }
    for (const match of line.matchAll(/\brefs:?\s+#(\d+)\b/giu)) {
      if (match[1]) {
        ids.add(match[1]);
      }
    }
    for (const match of line.matchAll(
      /\bwork[-_]item[-_]id:\s*([A-Za-z0-9_.-]+)/giu,
    )) {
      if (match[1]) {
        ids.add(match[1]);
      }
    }
  }
  return [...ids];
}

function extractWorkItemIdsFromPullRequest(
  pr: OpenWorkPullRequestInfo,
): readonly WorkItemId[] {
  if (isDependencyBotPullRequest(pr)) {
    return [];
  }
  const ids = new Set<string>();
  if (pr.workItemId !== undefined && pr.workItemId.trim().length > 0) {
    ids.add(pr.workItemId.trim());
  }
  const issueBranch = /(?:^|\/)(?:automation|factory)\/issue-(\d+)\b/i.exec(
    pr.headRefName,
  );
  if (issueBranch?.[1]) {
    ids.add(issueBranch[1]);
  }
  const slotItemBranch =
    /^work\/slot-\d+\/item-([A-Za-z0-9_.-]+)(?:\/|$)/i.exec(pr.headRefName);
  if (slotItemBranch?.[1]) {
    ids.add(slotItemBranch[1]);
  }
  if (pr.body !== undefined && pr.body.length > 0) {
    for (const bodyId of extractWorkItemIdsFromBody(pr.body)) {
      ids.add(bodyId);
    }
  }
  return [...ids].map((id) => asWorkItemId(id));
}

/** Classify currently open work pull requests to derive occupied slots and active work items. */
export function classifyOpenPullRequestsForWip(
  openPrs: readonly OpenWorkPullRequestInfo[],
): WipClassificationResult {
  const occupiedSlotIds = new Set<string>();
  const activeWorkItemIds = new Set<string>();
  const claimedWorkItemIds = new Set<string>();
  const autonomousWorkItemIds = new Set<string>();
  const unnamedAutonomousWorkItemIds = new Set<string>();
  const activePrNumbers: number[] = [];
  let unnamedAutonomousCount = 0;

  for (const pr of openPrs) {
    activePrNumbers.push(pr.number);
    if (isDependencyBotPullRequest(pr)) {
      continue;
    }
    const workItemIds = extractWorkItemIdsFromPullRequest(pr);
    for (const workItemId of workItemIds) {
      activeWorkItemIds.add(workItemId);
      claimedWorkItemIds.add(workItemId);
    }
    const slot = pr.slotId?.trim() || extractSlotIdFromBranch(pr.headRefName);
    if (slot !== undefined && slot.length > 0) {
      occupiedSlotIds.add(slot);
      if (isAutonomousWorkPullRequest(pr)) {
        for (const workItemId of workItemIds) {
          autonomousWorkItemIds.add(workItemId);
        }
      }
    } else if (isAutonomousWorkPullRequest(pr)) {
      unnamedAutonomousCount += 1;
      for (const workItemId of workItemIds) {
        autonomousWorkItemIds.add(workItemId);
        unnamedAutonomousWorkItemIds.add(workItemId);
      }
    }
  }

  return {
    activePrNumbers,
    occupiedSlotIds,
    activeWorkItemIds,
    claimedWorkItemIds,
    autonomousWorkItemIds,
    unnamedAutonomousCount,
    unnamedAutonomousWorkItemIds,
  };
}
