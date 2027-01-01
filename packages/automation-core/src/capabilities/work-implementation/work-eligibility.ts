import { asWorkItemId, type WorkItemId } from "#shared/kernel/index.ts";
import { hasIssueHoldLabel, type SkipReasonCode } from "#shared/work-tracking/index.ts";

export const DEFAULT_MAX_FAILURE_ATTEMPTS = 2;

export type WorkSize = "small" | "medium" | "large";

const SIZE_ALIASES: Readonly<Record<string, WorkSize>> = Object.freeze({
  xs: "small",
  s: "small",
  small: "small",
  m: "medium",
  medium: "medium",
  l: "large",
  xl: "large",
  large: "large",
});

const BLOCKED_BY_BODY_PATTERN = /\b(?:blocked\s+by|depends\s+on)\s+#([1-9][0-9]*)\b/giu;
const BLOCKED_LABEL_PATTERN = /^(?:blocked|status:blocked)$/iu;
const SIZE_LABEL_PATTERN = /^size:\s*(.+)$/iu;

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

export interface WorkEligibilityCandidate {
  readonly workItemId: WorkItemId;
  readonly state: "open" | "closed";
  readonly labels?: readonly string[] | undefined;
  readonly size?: string | undefined;
  readonly explicitManualDispatch?: boolean | undefined;
  readonly blockedByCount?: number | undefined;
  readonly blockedByIds?: readonly WorkItemId[] | undefined;
  readonly body?: string | undefined;
  readonly openSubIssuesCount?: number | undefined;
  readonly subIssuesSummary?: SubIssuesSummary | null | undefined;
  readonly cooldownUntilIso?: string | undefined;
  readonly latestFailure?: WorkItemFailureMarker | null | undefined;
  readonly alreadyClaimed?: boolean | undefined;
  readonly activePullRequestExists?: boolean | undefined;
}

export interface WorkEligibilityContext {
  readonly maxFailureAttempts?: number | undefined;
  readonly openIds?: ReadonlySet<WorkItemId> | undefined;
  readonly holdLabels?: readonly string[] | undefined;
  readonly nowMs?: number | undefined;
}

export interface WorkEligibilityDecision {
  readonly eligible: boolean;
  readonly reasonCode: SkipReasonCode | "admitted-conwip-slot" | "admitted-explicit-dispatch";
  readonly reason: string;
}

export function normalizeWorkSize(raw: string | undefined | null): WorkSize | "" {
  if (typeof raw !== "string") return "";
  return SIZE_ALIASES[raw.trim().toLowerCase()] ?? "";
}

export function extractBlockedByBodyRefs(body: string | undefined | null): readonly string[] {
  const text = String(body ?? "");
  const ids = new Set<string>();
  for (const match of text.matchAll(BLOCKED_BY_BODY_PATTERN)) {
    if (match[1]) ids.add(match[1]);
  }
  return [...ids];
}

function hasBlockedLabel(labels: readonly string[] | undefined): boolean {
  return (labels ?? []).some((label) => BLOCKED_LABEL_PATTERN.test(label.trim()));
}

export function resolveOpenSubIssuesCount(item: {
  readonly openSubIssuesCount?: number | undefined;
  readonly subIssuesSummary?: SubIssuesSummary | null | undefined;
}): number {
  if (
    typeof item.openSubIssuesCount === "number" &&
    Number.isFinite(item.openSubIssuesCount) &&
    item.openSubIssuesCount > 0
  ) {
    return Math.trunc(item.openSubIssuesCount);
  }
  const total = item.subIssuesSummary?.total;
  const completed = item.subIssuesSummary?.completed ?? 0;
  if (typeof total === "number" && Number.isFinite(total) && total > 0) {
    const safeCompleted =
      typeof completed === "number" && Number.isFinite(completed) ? completed : 0;
    return Math.max(0, Math.trunc(total) - Math.trunc(safeCompleted));
  }
  return 0;
}

function resolveCandidateSize(candidate: WorkEligibilityCandidate): WorkSize | "" {
  const direct = normalizeWorkSize(candidate.size);
  if (direct !== "") return direct;
  for (const label of candidate.labels ?? []) {
    const match = SIZE_LABEL_PATTERN.exec(label.trim());
    if (!match?.[1]) continue;
    const mapped = normalizeWorkSize(match[1]);
    if (mapped !== "") return mapped;
  }
  return "";
}

function reject(reasonCode: SkipReasonCode, reason: string): WorkEligibilityDecision {
  return { eligible: false, reasonCode, reason };
}

function isFutureTimestamp(iso: string, nowMs: number): boolean {
  if (!Number.isFinite(nowMs)) return false;
  const parsedMs = Date.parse(iso);
  return Number.isFinite(parsedMs) && parsedMs > nowMs;
}

export function checkFailureMarker(
  failure: WorkItemFailureMarker,
  nowMs: number,
  maxFailureAttempts = DEFAULT_MAX_FAILURE_ATTEMPTS,
): WorkEligibilityDecision | null {
  const failureClass = String(failure.failureClass ?? "")
    .trim()
    .toLowerCase();
  if (failure.unreadComments || failureClass === "unread-comments") {
    return reject("unread-comments", "not all of its comments could be read");
  }
  const checkpoint = failure.maxTurnsNextAfter ?? failure.nextAfter ?? "";
  if (failureClass === "max-turns" && !Number.isFinite(Date.parse(checkpoint))) {
    return reject(
      "failure-circuit-breaker",
      "latest work-failure marker has class=max-turns (exceeded maxTurns cap)",
    );
  }
  if (typeof failure.attempt === "number" && failure.attempt >= maxFailureAttempts) {
    return reject(
      "failure-circuit-breaker",
      `latest work-failure marker reached attempt=${failure.attempt} (circuit breaker open)`,
    );
  }
  if (failure.nextAfter && isFutureTimestamp(failure.nextAfter, nowMs)) {
    return reject(
      "active-cooldown",
      `in failure cooldown until ${failure.nextAfter} (class=${failureClass || "unknown"})`,
    );
  }
  return null;
}

function checkFailureAndCooldown(
  candidate: WorkEligibilityCandidate,
  nowMs: number,
  maxFailureAttempts: number,
): WorkEligibilityDecision | null {
  if (candidate.latestFailure && !candidate.explicitManualDispatch) {
    const failureDecision = checkFailureMarker(candidate.latestFailure, nowMs, maxFailureAttempts);
    if (failureDecision !== null) return failureDecision;
  }
  if (candidate.cooldownUntilIso && isFutureTimestamp(candidate.cooldownUntilIso, nowMs)) {
    return reject("active-cooldown", `in failure cooldown until ${candidate.cooldownUntilIso}`);
  }
  return null;
}

function checkClaimAndHold(
  candidate: WorkEligibilityCandidate,
  holdLabels: readonly string[] | undefined,
): WorkEligibilityDecision | null {
  if (candidate.state !== "open") {
    return reject("item-closed", "work item is closed");
  }
  if (candidate.activePullRequestExists) {
    return reject("active-open-pr", "active open pull request exists");
  }
  if (candidate.alreadyClaimed) {
    return reject("already-claimed", "work item is already claimed");
  }
  if (hasIssueHoldLabel(candidate.labels ?? [], holdLabels)) {
    return reject("human-hold", "work item carries a hold label");
  }
  return null;
}

function checkDependencyBlockers(
  candidate: WorkEligibilityCandidate,
  openIds: ReadonlySet<WorkItemId>,
): WorkEligibilityDecision | null {
  if (candidate.explicitManualDispatch) return null;
  const openSubIssues = resolveOpenSubIssuesCount(candidate);
  if (openSubIssues > 0) {
    return reject(
      "parent-has-open-sub-issues",
      `parent issue has ${openSubIssues} open sub-issue(s); only leaf issues are eligible`,
    );
  }
  const unresolvedDeps = (candidate.blockedByIds ?? []).some(
    (dep) => dep !== candidate.workItemId && openIds.has(dep),
  );
  const unresolvedBodyRefs =
    candidate.body === undefined
      ? false
      : extractBlockedByBodyRefs(candidate.body).some((ref) => {
          const id = asWorkItemId(ref);
          return id !== candidate.workItemId && openIds.has(id);
        });
  if ((candidate.blockedByCount ?? 0) > 0 || unresolvedDeps || unresolvedBodyRefs) {
    return reject("blocked-by-dependency", "blocked by open dependency");
  }
  if (hasBlockedLabel(candidate.labels)) {
    return reject("blocked-label", "work item carries a blocked label");
  }
  return null;
}

export function evaluateWorkEligibility(
  candidate: WorkEligibilityCandidate,
  context: WorkEligibilityContext,
): WorkEligibilityDecision {
  const claimOrHold = checkClaimAndHold(candidate, context.holdLabels);
  if (claimOrHold !== null) return claimOrHold;

  const failureRejection = checkFailureAndCooldown(
    candidate,
    context.nowMs ?? Number.NaN,
    context.maxFailureAttempts ?? DEFAULT_MAX_FAILURE_ATTEMPTS,
  );
  if (failureRejection !== null) return failureRejection;

  if (!candidate.explicitManualDispatch && resolveCandidateSize(candidate) === "large") {
    return reject(
      "size-exceeds-cap",
      "Size is 'large' (excluded from automatic slot allocation; split into smaller work items)",
    );
  }
  const dependencyRejection = checkDependencyBlockers(
    candidate,
    context.openIds ?? new Set<WorkItemId>(),
  );
  if (dependencyRejection !== null) return dependencyRejection;

  return {
    eligible: true,
    reasonCode: candidate.explicitManualDispatch
      ? "admitted-explicit-dispatch"
      : "admitted-conwip-slot",
    reason: "",
  };
}
