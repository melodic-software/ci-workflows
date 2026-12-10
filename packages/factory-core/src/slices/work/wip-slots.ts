/**
 * Pure Policy Pass: dynamic WIP slot allocator (replacing static `work-resolve-issue-slot-<n>`
 * workflow copies). Uses Wave 3.1 CONWIP replenishment and bypass rules via `slices/sweep`.
 */

import {
  evaluateConwipReplenishment,
  isConwipBypassEligible,
} from "../../shared/conwip.ts";
import type {
  ActiveWipItem,
  IssuePriority,
  WipAllocationResult,
  WipCandidateFailureMarker,
  WipCandidateIssue,
  WipSlotAssignment,
} from "../../shared/policy-types.ts";

const PRIORITY_RANK: Readonly<Record<IssuePriority, number>> = Object.freeze({
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  none: 4,
});

const DEFAULT_MAX_CONCURRENT = 4;
const FAILURE_MAX_ATTEMPTS = 2;
const FAILURE_MARKER_PATTERN = /<!--\s*factory-work-failure\b([^>]*?)-->/giu;
const FAILURE_TOKEN_PATTERN = /\b([a-z][a-z0-9-]*)=([^\s]+)/giu;

export function parseLatestWorkFailureMarker(
  comments: readonly (string | { readonly body?: string })[],
): WipCandidateFailureMarker | null {
  const markers: WipCandidateFailureMarker[] = [];
  for (const comment of comments) {
    const body =
      typeof comment === "string" ? comment : String(comment?.body ?? "");
    FAILURE_MARKER_PATTERN.lastIndex = 0;
    for (const match of body.matchAll(FAILURE_MARKER_PATTERN)) {
      const attrs: Record<string, string> = {};
      for (const token of (match[1] ?? "").matchAll(FAILURE_TOKEN_PATTERN)) {
        const key = token[1]?.toLowerCase();
        const val = token[2];
        if (key && val) attrs[key] = val;
      }
      const attemptRaw = Number.parseInt(attrs.attempt ?? "", 10);
      markers.push({
        failureClass: String(attrs.class ?? "")
          .trim()
          .toLowerCase(),
        attempt:
          Number.isSafeInteger(attemptRaw) && attemptRaw > 0 ? attemptRaw : 0,
        nextAfter: String(attrs["next-after"] ?? "").trim(),
      });
    }
  }
  if (markers.length === 0) return null;

  let sawMaxTurns = false;
  let maxAttempt = 0;
  let latestNonRateLimit: WipCandidateFailureMarker | null = null;
  let bestNextAfter = "";
  let bestNextAfterMs = Number.NEGATIVE_INFINITY;
  let bestNextAfterClass = "";

  for (let i = markers.length - 1; i >= 0; i -= 1) {
    const marker = markers[i];
    if (!marker) continue;
    if (marker.failureClass === "max-turns") sawMaxTurns = true;
    if ((marker.attempt ?? 0) > maxAttempt) maxAttempt = marker.attempt ?? 0;
    if (!latestNonRateLimit && marker.failureClass !== "rate-limit") {
      latestNonRateLimit = marker;
    }
    if (marker.nextAfter) {
      const parsedMs = Date.parse(marker.nextAfter);
      if (Number.isFinite(parsedMs) && parsedMs > bestNextAfterMs) {
        bestNextAfterMs = parsedMs;
        bestNextAfter = marker.nextAfter;
        bestNextAfterClass = marker.failureClass ?? "";
      }
    }
  }

  const newest = markers[markers.length - 1];
  const failureClass = sawMaxTurns
    ? "max-turns"
    : maxAttempt >= FAILURE_MAX_ATTEMPTS
      ? (latestNonRateLimit?.failureClass ?? newest?.failureClass ?? "")
      : bestNextAfterClass ||
        (latestNonRateLimit?.failureClass ?? newest?.failureClass ?? "");

  return Object.freeze({
    failureClass,
    attempt: maxAttempt,
    nextAfter: bestNextAfter,
  });
}

export function getWipCandidateSkipReason(
  issue: WipCandidateIssue,
  nowMs: number,
): string | null {
  const size = String(issue.size ?? "")
    .trim()
    .toLowerCase();
  if (size === "large") {
    return "size-large";
  }
  const latestFailure = issue.latestFailure;
  if (!latestFailure) return null;
  const failureClass = String(latestFailure.failureClass ?? "")
    .trim()
    .toLowerCase();
  if (failureClass === "max-turns") {
    return "failure-max-turns";
  }
  if (
    typeof latestFailure.attempt === "number" &&
    Number.isFinite(latestFailure.attempt) &&
    latestFailure.attempt >= FAILURE_MAX_ATTEMPTS
  ) {
    return "failure-max-attempts";
  }
  if (latestFailure.nextAfter) {
    const nextAfterMs = Date.parse(latestFailure.nextAfter);
    if (Number.isFinite(nextAfterMs) && nextAfterMs > nowMs) {
      return "failure-cooldown";
    }
  }
  return null;
}

export interface WipOpenPullRequest {
  readonly number?: number;
  readonly body?: string;
  readonly headRef?: string;
  readonly authorLogin?: string;
  readonly authorType?: string;
  readonly isDraft?: boolean;
}

export interface ClassifiedOpenPullRequests {
  readonly activeWork: readonly ActiveWipItem[];
  readonly claimedIssues: readonly number[];
}

const DEPENDENCY_BOT_LOGINS = new Set(["dependabot[bot]", "renovate[bot]"]);
const DEPENDENCY_BOT_BRANCH_PREFIXES = ["dependabot/", "renovate/"];

const NON_FACTORY_BOT_LOGINS = new Set([
  ...DEPENDENCY_BOT_LOGINS,
  "melodic-standards-sync[bot]",
  "release-please[bot]",
  "pre-commit-ci[bot]",
  "allcontributors[bot]",
  "codecov[bot]",
]);
const NON_FACTORY_BOT_BRANCH_PREFIXES = [
  ...DEPENDENCY_BOT_BRANCH_PREFIXES,
  "standards-sync/",
  "sync-standards/",
  "chore/standards-sync",
  "release-please--",
];

function isDependencyBotPullRequest(pr: WipOpenPullRequest): boolean {
  const login = String(pr.authorLogin ?? "")
    .trim()
    .toLowerCase();
  const headRef = String(pr.headRef ?? "")
    .trim()
    .toLowerCase();
  return (
    DEPENDENCY_BOT_LOGINS.has(login) ||
    DEPENDENCY_BOT_BRANCH_PREFIXES.some((prefix) => headRef.startsWith(prefix))
  );
}

function isNonFactoryBotPullRequest(pr: WipOpenPullRequest): boolean {
  const login = String(pr.authorLogin ?? "")
    .trim()
    .toLowerCase();
  const headRef = String(pr.headRef ?? "")
    .trim()
    .toLowerCase();
  return (
    NON_FACTORY_BOT_LOGINS.has(login) ||
    NON_FACTORY_BOT_BRANCH_PREFIXES.some((prefix) => headRef.startsWith(prefix))
  );
}

function isAutonomousFactoryPullRequest(pr: WipOpenPullRequest): boolean {
  if (isNonFactoryBotPullRequest(pr)) return false;
  const headRef = String(pr.headRef ?? "").trim();
  if (headRef.startsWith("factory/")) return true;
  const login = String(pr.authorLogin ?? "")
    .trim()
    .toLowerCase();
  return pr.authorType === "Bot" || login.endsWith("[bot]");
}

function extractReferencedIssueNumbers(pr: WipOpenPullRequest): number[] {
  if (isDependencyBotPullRequest(pr)) return [];
  const nums = new Set<number>();
  const body = String(pr.body ?? "");
  for (const match of body.matchAll(
    /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs):?\s+#(\d+)\b/giu,
  )) {
    const n = Number(match[1]);
    if (Number.isInteger(n) && n > 0) nums.add(n);
  }
  const branchMatch = /^factory\/issue-(\d+)\b/iu.exec(
    String(pr.headRef ?? "").trim(),
  );
  if (branchMatch) {
    const n = Number(branchMatch[1]);
    if (Number.isInteger(n) && n > 0) nums.add(n);
  }
  return [...nums];
}

/**
 * Separate open PR issue references into `claimedIssues` (all non-Dependabot open
 * PRs, including human and draft PRs, used only for duplicate prevention) and
 * `activeWork` (autonomous factory PRs that consume WIP slots).
 */
export function classifyOpenPullRequestsForWip(
  openPullRequests: readonly WipOpenPullRequest[],
): ClassifiedOpenPullRequests {
  const claimedIssuesSet = new Set<number>();
  const activeWork: ActiveWipItem[] = [];
  for (const pr of openPullRequests) {
    if (!pr || typeof pr !== "object") continue;
    const referenced = extractReferencedIssueNumbers(pr);
    for (const num of referenced) {
      claimedIssuesSet.add(num);
    }
    const primaryIssue = referenced[0];
    if (isAutonomousFactoryPullRequest(pr) && primaryIssue !== undefined) {
      activeWork.push(Object.freeze({ issueNumber: primaryIssue }));
    }
  }
  return Object.freeze({
    activeWork: Object.freeze(activeWork),
    claimedIssues: Object.freeze([...claimedIssuesSet]),
  });
}

/**
 * Pick the next lowest free dynamic slot id (`slot-1`, `slot-2`, ...).
 */
function claimNextSlotId(
  usedSlots: Set<string>,
  maxConcurrent: number,
): string | null {
  for (let index = 1; index <= maxConcurrent; index += 1) {
    const candidate = `slot-${index}`;
    if (!usedSlots.has(candidate)) {
      usedSlots.add(candidate);
      return candidate;
    }
  }
  return null;
}

export interface AllocateWipSlotsParams {
  readonly candidates: readonly WipCandidateIssue[];
  readonly activeWork: readonly ActiveWipItem[];
  readonly claimedIssues?: readonly number[];
  readonly openPullRequests?: readonly WipOpenPullRequest[];
  readonly maxConcurrent?: number;
  readonly nowIso?: string;
  readonly conwip?: {
    readonly enabled?: boolean;
    readonly lowWater: number;
    readonly highWater: number;
    readonly bypassLabels: readonly string[];
  };
}

/**
 * Dynamically allocate free WIP slots to eligible ready issues without static
 * per-slot workflow files. Priority order: CONWIP bypass items (human, main-red,
 * changelog, configured bypass labels) -> priority rank -> issue number.
 *
 * `activeWork` represents slot-consuming autonomous work (factory PRs and
 * in-progress Factory Work runs). `claimedIssues` represents issues already
 * referenced by any open PR (including human/draft PRs) so they are skipped
 * for duplicate prevention without consuming autonomous WIP slots. When
 * `openPullRequests` is provided, PRs are classified automatically.
 */
export function allocateWipSlots({
  candidates,
  activeWork,
  claimedIssues = [],
  openPullRequests = [],
  maxConcurrent = DEFAULT_MAX_CONCURRENT,
  nowIso,
  conwip = { enabled: true, lowWater: 10, highWater: 25, bypassLabels: [] },
}: AllocateWipSlotsParams): WipAllocationResult {
  const parsedNowMs = nowIso ? Date.parse(nowIso) : Number.NaN;
  const nowMs = Number.isFinite(parsedNowMs) ? parsedNowMs : Date.now();
  const safeMax = Math.max(1, Math.trunc(maxConcurrent));
  const classifiedPrs = classifyOpenPullRequestsForWip(openPullRequests);
  const claimedIssueSet = new Set<number>();
  const activeIssueSet = new Set<number>();
  const usedSlots = new Set<string>();
  let activeCount = 0;

  for (const item of activeWork) {
    activeCount += 1;
    if (Number.isInteger(item.issueNumber) && item.issueNumber > 0) {
      claimedIssueSet.add(item.issueNumber);
      activeIssueSet.add(item.issueNumber);
    }
    if (typeof item.slotId === "string" && item.slotId.trim() !== "") {
      usedSlots.add(item.slotId);
    }
  }
  for (const item of classifiedPrs.activeWork) {
    if (activeIssueSet.has(item.issueNumber)) continue;
    activeCount += 1;
    activeIssueSet.add(item.issueNumber);
    claimedIssueSet.add(item.issueNumber);
    claimNextSlotId(usedSlots, safeMax);
  }
  for (const issueNumber of [
    ...claimedIssues,
    ...classifiedPrs.claimedIssues,
  ]) {
    if (Number.isInteger(issueNumber) && issueNumber > 0) {
      claimedIssueSet.add(issueNumber);
    }
  }
  const availableSlots = Math.max(0, safeMax - activeCount);
  const conwipPlan = evaluateConwipReplenishment({
    readyCount: candidates.length,
    lowWater: conwip.lowWater,
    highWater: conwip.highWater,
    enabled: conwip.enabled ?? true,
  });

  const eligible = candidates
    .filter(
      (issue) =>
        Number.isInteger(issue.number) &&
        issue.number > 0 &&
        !claimedIssueSet.has(issue.number) &&
        (issue.blockedByCount ?? 0) === 0 &&
        getWipCandidateSkipReason(issue, nowMs) === null,
    )
    .map((issue) => {
      const priority: IssuePriority = issue.priority ?? "none";
      const bypassedConwip = isConwipBypassEligible(issue, conwip.bypassLabels);
      return { issue, priority, bypassedConwip };
    })
    .sort((left, right) => {
      if (left.bypassedConwip !== right.bypassedConwip) {
        return left.bypassedConwip ? -1 : 1;
      }
      const rankDiff =
        (PRIORITY_RANK[left.priority] ?? PRIORITY_RANK.none) -
        (PRIORITY_RANK[right.priority] ?? PRIORITY_RANK.none);
      if (rankDiff !== 0) return rankDiff;
      return left.issue.number - right.issue.number;
    });

  const assignments: WipSlotAssignment[] = [];
  for (const item of eligible) {
    if (assignments.length >= availableSlots) break;
    const slotId = claimNextSlotId(usedSlots, safeMax);
    if (slotId === null) break;
    assignments.push(
      Object.freeze({
        slotId,
        issueNumber: item.issue.number,
        priority: item.priority,
        bypassedConwip: item.bypassedConwip,
      }),
    );
  }

  return Object.freeze({
    assignments: Object.freeze(assignments),
    activeCount,
    maxConcurrent: safeMax,
    availableSlots,
    saturated: availableSlots === 0,
    conwipState: conwipPlan.state,
  });
}
