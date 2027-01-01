import { isDependencyBotPullRequest, isPullRequestFromBot } from "#shared/code-hosting/index.ts";
import type { WorkItemId } from "#shared/kernel/index.ts";

export interface OpenWorkPullRequest {
  readonly number: number;
  readonly headRefName: string;
  readonly authorLogin?: string;
  readonly authorType?: string;
  readonly slotId?: string;
  readonly workItemIds?: readonly WorkItemId[];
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

const NON_AUTOMATION_BOT_LOGINS = new Set([
  "melodic-standards-sync[bot]",
  "release-please[bot]",
  "pre-commit-ci[bot]",
  "allcontributors[bot]",
  "codecov[bot]",
]);

const NON_AUTOMATION_BOT_BRANCH_PREFIXES = [
  "standards-sync/",
  "sync-standards/",
  "chore/standards-sync",
  "release-please--",
];

function extractSlotIdFromBranch(headRefName: string): string | undefined {
  const match = /(?:^|\/)(slot-\d+)(?:\/|-|$)/i.exec(headRefName);
  return match?.[1]?.toLowerCase();
}

function isAutonomousWorkPullRequest(pr: OpenWorkPullRequest): boolean {
  if (isPullRequestFromBot(pr, NON_AUTOMATION_BOT_LOGINS, NON_AUTOMATION_BOT_BRANCH_PREFIXES)) {
    return false;
  }
  if (
    (pr.slotId?.trim().length ?? 0) > 0 ||
    extractSlotIdFromBranch(pr.headRefName) !== undefined
  ) {
    return true;
  }
  const branch = pr.headRefName.trim().toLowerCase();
  if (branch.startsWith("automation/")) {
    return true;
  }
  const login = (pr.authorLogin ?? "").trim().toLowerCase();
  return pr.authorType === "Bot" || login.endsWith("[bot]");
}

function addAll(target: Set<string>, values: readonly string[]): void {
  for (const value of values) {
    target.add(value);
  }
}

export function classifyOpenPullRequestsForWip(
  openPrs: readonly OpenWorkPullRequest[],
): WipClassificationResult {
  const occupiedSlotIds = new Set<string>();
  const activeWorkItemIds = new Set<string>();
  const autonomousWorkItemIds = new Set<string>();
  const unnamedAutonomousWorkItemIds = new Set<string>();
  const activePrNumbers: number[] = [];
  let unnamedAutonomousCount = 0;

  for (const pr of openPrs) {
    activePrNumbers.push(pr.number);
    const workItemIds = pr.workItemIds ?? [];
    addAll(activeWorkItemIds, workItemIds);
    if (isDependencyBotPullRequest(pr)) {
      continue;
    }
    const slot = pr.slotId?.trim() || extractSlotIdFromBranch(pr.headRefName);
    if (slot) {
      occupiedSlotIds.add(slot);
    }
    if (!isAutonomousWorkPullRequest(pr)) {
      continue;
    }
    addAll(autonomousWorkItemIds, workItemIds);
    if (!slot) {
      unnamedAutonomousCount += 1;
      addAll(unnamedAutonomousWorkItemIds, workItemIds);
    }
  }

  return {
    activePrNumbers,
    occupiedSlotIds,
    activeWorkItemIds,
    claimedWorkItemIds: activeWorkItemIds,
    autonomousWorkItemIds,
    unnamedAutonomousCount,
    unnamedAutonomousWorkItemIds,
  };
}
