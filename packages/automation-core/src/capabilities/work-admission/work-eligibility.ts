import { asWorkItemId, type WorkItemId } from "#shared/kernel/index.ts";
import { hasIssueHoldLabel, type SkipReasonCode } from "#shared/work-tracking/index.ts";

import type {
  AdmissionCandidateInput,
  AdmissionReasonCode,
  WorkAdmissionState,
  WorkEligibilityPolicy,
} from "./admission-types.ts";

export type { WorkEligibilityPolicy };

export const DEFAULT_WORK_STATUS_FIELD = "Work status";
export const ADMISSION_SOURCE_WORK_STATUS = "ready";
export const ADMISSION_TARGET_WORK_STATUS = "agent-ready";
export const ADMISSION_ACTIVE_WORK_STATUSES = Object.freeze([
  ADMISSION_TARGET_WORK_STATUS,
  "in-progress",
] as const);
const DEFAULT_REQUIRED_WORK_STATUS = ADMISSION_TARGET_WORK_STATUS;
export const DEFAULT_MAX_FAILURE_ATTEMPTS = 2;

export const WORK_SIZES = Object.freeze(["small", "medium", "large"] as const);
export type WorkSize = (typeof WORK_SIZES)[number];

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

export interface WorkEligibilityContext {
  readonly policy: WorkEligibilityPolicy;
  readonly openIds?: ReadonlySet<WorkItemId> | undefined;
  readonly prWorkIds?: ReadonlySet<WorkItemId> | undefined;
  readonly claimedIds?: ReadonlySet<WorkItemId> | undefined;
  readonly targetsFilter?: readonly string[] | undefined;
  readonly scopeFilter?: string | undefined;
  readonly readyLabels?: readonly string[] | undefined;
  readonly holdLabels?: readonly string[] | undefined;
  readonly nowMs?: number | undefined;
  readonly nowIso?: string | undefined;
}

export interface WorkEligibilityDecision {
  readonly eligible: boolean;
  readonly state: WorkAdmissionState;
  readonly reasonCode: AdmissionReasonCode;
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

export function hasBlockedLabel(labels: readonly string[] | undefined): boolean {
  return (labels ?? []).some((label) => BLOCKED_LABEL_PATTERN.test(label.trim()));
}

export function resolveOpenSubIssuesCount(item: {
  readonly openSubIssuesCount?: number | undefined;
  readonly subIssuesSummary?:
    | { readonly total?: number | undefined; readonly completed?: number | undefined }
    | null
    | undefined;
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

export function hasAnyLabel(labels: readonly string[], wanted: readonly string[]): boolean {
  if (wanted.length === 0) return false;
  const wantedSet = new Set(wanted.map((w) => w.trim().toLowerCase()));
  return labels.some((label) => wantedSet.has(label.trim().toLowerCase()));
}

function resolveCandidateSize(candidate: AdmissionCandidateInput): WorkSize | "" {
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

function matchesTargetScope(
  candidate: AdmissionCandidateInput,
  targetsFilter: readonly string[],
  scopeFilter: string,
): boolean {
  if (targetsFilter.length === 0 && scopeFilter === "") return true;
  const candidateTargets = (candidate.targets ?? []).map((t) => t.trim().toLowerCase());
  const candidateLabels = (candidate.labels ?? []).map((l) => l.trim().toLowerCase());
  if (targetsFilter.length > 0) {
    const matchedTarget = targetsFilter.some((target) => {
      const needle = target.trim().toLowerCase();
      return (
        candidateTargets.some((ct) => ct === needle || ct.startsWith(`${needle}/`)) ||
        candidateLabels.some((lbl) => lbl === `target:${needle}`)
      );
    });
    if (!matchedTarget) return false;
  }
  if (scopeFilter === "") return true;
  const scopeNeedle = scopeFilter.trim().toLowerCase();
  return (
    candidateTargets.some((ct) => ct.includes(scopeNeedle)) ||
    candidateLabels.some((lbl) => lbl === scopeNeedle || lbl === `scope:${scopeNeedle}`)
  );
}

function isCandidateReady(
  candidate: AdmissionCandidateInput,
  requiredStatus: string,
  readyLabels: readonly string[],
): boolean {
  if (candidate.explicitManualDispatch) return true;
  if (candidate.ready !== undefined) return Boolean(candidate.ready);
  const status = candidate.workStatus?.trim().toLowerCase() ?? "";
  if (status !== "") return status === requiredStatus;
  if (readyLabels.length === 0) return true;
  return hasAnyLabel(candidate.labels ?? [], readyLabels);
}

function reject(
  state: WorkAdmissionState,
  reasonCode: SkipReasonCode,
  reason: string,
): WorkEligibilityDecision {
  return { eligible: false, state, reasonCode, reason };
}

function isFutureTimestamp(iso: string, nowMs: number): boolean {
  if (!Number.isFinite(nowMs)) return false;
  const parsedMs = Date.parse(iso);
  return Number.isFinite(parsedMs) && parsedMs > nowMs;
}

export function checkFailureMarker(
  failure: NonNullable<AdmissionCandidateInput["latestFailure"]>,
  nowMs: number,
  maxFailureAttempts = DEFAULT_MAX_FAILURE_ATTEMPTS,
): WorkEligibilityDecision | null {
  const failureClass = String(failure.failureClass ?? "")
    .trim()
    .toLowerCase();
  if (failure.unreadComments || failureClass === "unread-comments") {
    return reject("skipped-hold", "unread-comments", "not all of its comments could be read");
  }
  const checkpoint = failure.maxTurnsNextAfter ?? failure.nextAfter ?? "";
  if (failureClass === "max-turns" && !Number.isFinite(Date.parse(checkpoint))) {
    return reject(
      "skipped-hold",
      "failure-circuit-breaker",
      "latest work-failure marker has class=max-turns (exceeded maxTurns cap)",
    );
  }
  if (typeof failure.attempt === "number" && failure.attempt >= maxFailureAttempts) {
    return reject(
      "skipped-hold",
      "failure-circuit-breaker",
      `latest work-failure marker reached attempt=${failure.attempt} (circuit breaker open)`,
    );
  }
  if (failure.nextAfter && isFutureTimestamp(failure.nextAfter, nowMs)) {
    return reject(
      "skipped-hold",
      "active-cooldown",
      `in failure cooldown until ${failure.nextAfter} (class=${failureClass || "unknown"})`,
    );
  }
  return null;
}

function checkFailureAndCooldown(
  candidate: AdmissionCandidateInput,
  nowMs: number,
  maxFailureAttempts: number,
): WorkEligibilityDecision | null {
  if (candidate.latestFailure && !candidate.explicitManualDispatch) {
    const failureDecision = checkFailureMarker(candidate.latestFailure, nowMs, maxFailureAttempts);
    if (failureDecision !== null) return failureDecision;
  }
  if (candidate.cooldownUntilIso && isFutureTimestamp(candidate.cooldownUntilIso, nowMs)) {
    return reject(
      "skipped-hold",
      "active-cooldown",
      `in failure cooldown until ${candidate.cooldownUntilIso}`,
    );
  }
  return null;
}

function checkClaimAndHold(
  candidate: AdmissionCandidateInput,
  context: WorkEligibilityContext,
): WorkEligibilityDecision | null {
  const prWorkIds = context.prWorkIds ?? new Set<WorkItemId>();
  const claimedIds = context.claimedIds ?? new Set<WorkItemId>();
  if (!context.policy.enabled && !candidate.explicitManualDispatch) {
    return reject("closed", "admission-disabled", "work admission disabled in configuration");
  }
  if (candidate.state !== "open") {
    return reject("closed", "item-closed", "work item is closed");
  }
  if (candidate.activePullRequestExists || prWorkIds.has(candidate.workItemId)) {
    return reject("claimed-active", "active-open-pr", "active open pull request exists");
  }
  if (candidate.alreadyClaimed || claimedIds.has(candidate.workItemId)) {
    return reject("claimed-active", "already-claimed", "work item is already claimed");
  }
  if (hasIssueHoldLabel(candidate.labels ?? [], context.holdLabels)) {
    return reject("skipped-hold", "human-hold", "work item carries a hold label");
  }
  return null;
}

function resolveNowMs(context: WorkEligibilityContext): number {
  if (context.nowMs !== undefined) return context.nowMs;
  return context.nowIso ? Date.parse(context.nowIso) : Number.NaN;
}

function checkScopeAndReadiness(
  candidate: AdmissionCandidateInput,
  context: WorkEligibilityContext,
): WorkEligibilityDecision | null {
  if (!matchesTargetScope(candidate, context.targetsFilter ?? [], context.scopeFilter ?? "")) {
    return reject("outside-scope", "outside-target-scope", "outside target scope filter");
  }
  const requiredStatus = (context.policy.requiredWorkStatus ?? DEFAULT_REQUIRED_WORK_STATUS)
    .trim()
    .toLowerCase();
  if (!isCandidateReady(candidate, requiredStatus, context.readyLabels ?? [requiredStatus])) {
    const statusField = context.policy.statusField ?? DEFAULT_WORK_STATUS_FIELD;
    return reject("not-ready", "missing-ready-status", `${statusField} is not '${requiredStatus}'`);
  }
  return null;
}

function checkDependencyBlockers(
  candidate: AdmissionCandidateInput,
  openIds: ReadonlySet<WorkItemId>,
): WorkEligibilityDecision | null {
  if (candidate.explicitManualDispatch) return null;
  const openSubIssues = resolveOpenSubIssuesCount(candidate);
  if (openSubIssues > 0) {
    return reject(
      "blocked-dependency",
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
    return reject("blocked-dependency", "blocked-by-dependency", "blocked by open dependency");
  }
  if (hasBlockedLabel(candidate.labels)) {
    return reject("blocked-dependency", "blocked-label", "work item carries a blocked label");
  }
  return null;
}

export function evaluateWorkEligibility(
  candidate: AdmissionCandidateInput,
  context: WorkEligibilityContext,
): WorkEligibilityDecision {
  const claimOrHold = checkClaimAndHold(candidate, context);
  if (claimOrHold !== null) return claimOrHold;

  const failureRejection = checkFailureAndCooldown(
    candidate,
    resolveNowMs(context),
    context.policy.maxFailureAttempts ?? DEFAULT_MAX_FAILURE_ATTEMPTS,
  );
  if (failureRejection !== null) return failureRejection;

  if (!candidate.explicitManualDispatch && resolveCandidateSize(candidate) === "large") {
    return reject(
      "skipped-hold",
      "size-exceeds-cap",
      "Size is 'large' (excluded from automatic slot allocation; split into smaller work items)",
    );
  }
  const dependencyRejection = checkDependencyBlockers(
    candidate,
    context.openIds ?? new Set<WorkItemId>(),
  );
  if (dependencyRejection !== null) return dependencyRejection;

  const scopeOrReadiness = checkScopeAndReadiness(candidate, context);
  if (scopeOrReadiness !== null) return scopeOrReadiness;

  return {
    eligible: true,
    state: "admitted",
    reasonCode: candidate.explicitManualDispatch
      ? "admitted-explicit-dispatch"
      : "admitted-conwip-slot",
    reason: "",
  };
}
