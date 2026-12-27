import { isDependencyBotPullRequest } from "#shared/code-hosting/index.ts";
import {
  asWorkItemId,
  type StageReport,
  type WorkAdmissionConfig,
  type WorkItemId,
} from "#shared/kernel/index.ts";
import { extractClosedIssueIds } from "#shared/presentation/index.ts";

export const WORK_ADMISSION_STATES = Object.freeze([
  "admitted",
  "claimed-active",
  "blocked-dependency",
  "skipped-hold",
  "deferred-conwip",
  "not-ready",
  "outside-scope",
  "closed",
] as const);
export type WorkAdmissionState = (typeof WORK_ADMISSION_STATES)[number];

export const ADMISSION_REASON_CODES = Object.freeze([
  "admitted-conwip-slot",
  "admitted-urgent-bypass",
  "admitted-explicit-dispatch",
  "admission-disabled",
  "item-closed",
  "human-hold",
  "active-cooldown",
  "failure-circuit-breaker",
  "unread-comments",
  "size-exceeds-cap",
  "already-claimed",
  "active-open-pr",
  "blocked-by-dependency",
  "parent-has-open-sub-issues",
  "outside-target-scope",
  "missing-ready-status",
  "conwip-above-low-water",
  "conwip-ceiling-reached",
  "no-free-slot",
] as const);
export type AdmissionReasonCode = (typeof ADMISSION_REASON_CODES)[number];

export type AdmissionPriority = "critical" | "high" | "medium" | "low" | "none";

export interface WorkItemFailureMarker {
  readonly failureClass?: string | undefined;
  readonly attempt?: number | undefined;
  readonly nextAfter?: string | undefined;
  readonly maxTurnsNextAfter?: string | undefined;
  readonly unreadComments?: boolean | undefined;
}

export interface SubIssuesSummary {
  readonly total?: number | undefined;
  readonly completed?: number | undefined;
}

export interface AdmissionCandidateInput {
  readonly workItemId: WorkItemId;
  readonly state: "open" | "closed";
  readonly priority?: AdmissionPriority | undefined;
  readonly labels?: readonly string[] | undefined;
  readonly workStatus?: string | undefined;
  readonly size?: string | undefined;
  readonly ready?: boolean | undefined;
  readonly explicitManualDispatch?: boolean | undefined;
  readonly blockedByCount?: number | undefined;
  readonly blockedByIds?: readonly WorkItemId[] | undefined;
  readonly body?: string | undefined;
  readonly openSubIssuesCount?: number | undefined;
  readonly subIssuesSummary?: SubIssuesSummary | null | undefined;
  readonly targets?: readonly string[] | undefined;
  readonly cooldownUntilIso?: string | undefined;
  readonly latestFailure?: WorkItemFailureMarker | null | undefined;
  readonly alreadyClaimed?: boolean | undefined;
  readonly activePullRequestExists?: boolean | undefined;
}

export interface AdmissionOpenPrInput {
  readonly prNumber?: number | undefined;
  readonly body?: string | undefined;
  readonly headRef?: string | undefined;
  readonly authorLogin?: string | undefined;
  readonly title?: string | undefined;
  readonly workItemIds?: readonly WorkItemId[] | undefined;
  readonly slotId?: string | undefined;
}

export interface AdmissionActiveWorkInput {
  readonly workItemId?: WorkItemId | undefined;
  readonly issueNumber?: number | undefined;
  readonly slotId?: string | undefined;
}

export interface WorkEligibilityPolicy extends WorkAdmissionConfig {
  readonly statusField?: string | undefined;
  readonly requiredWorkStatus?: string | undefined;
  readonly maxFailureAttempts?: number | undefined;
}

export interface EvaluateWorkAdmissionInput {
  readonly policy: WorkEligibilityPolicy;
  readonly candidates: readonly AdmissionCandidateInput[];
  readonly openPullRequests?: readonly AdmissionOpenPrInput[] | undefined;
  readonly activeWork?: readonly AdmissionActiveWorkInput[] | undefined;
  readonly claimedWorkItemIds?: readonly WorkItemId[] | undefined;
  readonly maxConcurrent?: number | undefined;
  readonly targetsFilter?: readonly string[] | undefined;
  readonly scopeFilter?: string | undefined;
  readonly readyLabels?: readonly string[] | undefined;
  readonly holdLabels?: readonly string[] | undefined;
  readonly nowIso?: string | undefined;
  readonly repository?: string | undefined;
}

export interface WorkAdmissionDecision {
  readonly workItemId: WorkItemId;
  readonly state: WorkAdmissionState;
  readonly reasonCode: AdmissionReasonCode;
  readonly slotId?: string | undefined;
  readonly urgentBypass: boolean;
  readonly priority: AdmissionPriority;
}

export interface WorkAdmissionFsmResult {
  readonly band: "below-low" | "in-band" | "above-high";
  readonly effectiveLowWater: number;
  readonly effectiveHighWater: number;
  readonly occupiedCount: number;
  readonly openWorkPrCount: number;
  readonly remainingCapacity: number;
  readonly admitted: readonly WorkAdmissionDecision[];
  readonly decisions: readonly WorkAdmissionDecision[];
  readonly countsByState: Readonly<Record<WorkAdmissionState, number>>;
  readonly admittedWorkItemIds: readonly WorkItemId[];
  readonly report: StageReport;
  readonly summaryMarkdown: string;
}

const SLOT_BRANCH_PATTERN = /^automation\/(slot-\d+)\b/iu;
const ISSUE_BRANCH_PATTERN = /(?:^|\/)issue-(\d+)\b/iu;

function claimText(pr: AdmissionOpenPrInput, headRef: string): string {
  return isDependencyBotPullRequest({
    headRefName: headRef,
    authorLogin: pr.authorLogin,
  })
    ? ""
    : `${pr.title ?? ""}\n${pr.body ?? ""}`;
}

function extractPrClaimedIds(
  openPullRequests: readonly AdmissionOpenPrInput[],
  repository: string | undefined,
): {
  readonly prWorkIds: Set<WorkItemId>;
  readonly occupiedSlots: Set<string>;
} {
  const prWorkIds = new Set<WorkItemId>();
  const occupiedSlots = new Set<string>();
  for (const pr of openPullRequests) {
    if (pr.slotId && pr.slotId.trim() !== "") {
      occupiedSlots.add(pr.slotId.trim());
    }
    const headRef = pr.headRef ?? "";
    const slotMatch = SLOT_BRANCH_PATTERN.exec(headRef);
    if (slotMatch?.[1]) {
      occupiedSlots.add(slotMatch[1].toLowerCase());
    }
    const issueMatch = ISSUE_BRANCH_PATTERN.exec(headRef);
    if (issueMatch?.[1]) {
      prWorkIds.add(asWorkItemId(issueMatch[1]));
    }
    for (const id of extractClosedIssueIds(claimText(pr, headRef), repository)) {
      prWorkIds.add(asWorkItemId(id));
    }
    for (const id of pr.workItemIds ?? []) {
      prWorkIds.add(id);
    }
  }
  return { prWorkIds, occupiedSlots };
}

function activeWorkItemId(entry: AdmissionActiveWorkInput): WorkItemId | undefined {
  return (
    entry.workItemId ??
    (entry.issueNumber !== undefined && entry.issueNumber > 0
      ? asWorkItemId(String(entry.issueNumber))
      : undefined)
  );
}

function reserveUnnamedSlots(
  slotPool: readonly string[],
  occupiedSlots: Set<string>,
  unnamedActive: number,
): void {
  for (let idx = 0; idx < unnamedActive; idx += 1) {
    const free = slotPool.find((slot) => !occupiedSlots.has(slot));
    if (!free) break;
    occupiedSlots.add(free);
  }
}

export function resolveOccupiedState(
  openPullRequests: readonly AdmissionOpenPrInput[],
  activeWork: readonly AdmissionActiveWorkInput[],
  claimedWorkItemIds: readonly WorkItemId[],
  slotPool: readonly string[],
  repository?: string,
): {
  readonly prWorkIds: ReadonlySet<WorkItemId>;
  readonly claimedIds: Set<WorkItemId>;
  readonly occupiedSlots: Set<string>;
  readonly occupiedCount: number;
} {
  const { prWorkIds, occupiedSlots } = extractPrClaimedIds(openPullRequests, repository);
  const claimedIds = new Set<WorkItemId>([...prWorkIds, ...claimedWorkItemIds]);

  let unnamedActive = Math.max(0, openPullRequests.length - occupiedSlots.size);
  for (const entry of activeWork) {
    const resolvedId = activeWorkItemId(entry);
    const alreadyInPrs = resolvedId !== undefined && prWorkIds.has(resolvedId);
    if (resolvedId !== undefined) {
      claimedIds.add(resolvedId);
    }
    if (entry.slotId && !occupiedSlots.has(entry.slotId)) {
      occupiedSlots.add(entry.slotId);
      if (alreadyInPrs && unnamedActive > 0) unnamedActive -= 1;
    } else if (!alreadyInPrs) {
      unnamedActive += 1;
    }
  }
  reserveUnnamedSlots(slotPool, occupiedSlots, unnamedActive);
  const occupiedCount = Math.max(openPullRequests.length, occupiedSlots.size, activeWork.length);
  return { prWorkIds, claimedIds, occupiedSlots, occupiedCount };
}
