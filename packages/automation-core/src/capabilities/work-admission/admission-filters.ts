/**
 * Pure candidate deduplication, sorting, and pre-capacity classification helpers
 * for the Work Admission FSM. Zero I/O.
 */

import type {
  ResolvedAutomationConfig,
  WorkItemId,
} from "#shared/kernel/index.ts";
import { hasHumanHoldLabel } from "#shared/work-tracking/index.ts";
import {
  type AdmissionCandidateInput,
  type AdmissionReasonCode,
  PRIORITY_RANK,
  type WorkAdmissionState,
} from "./admission-types.ts";

function compareWorkItemIds(left: WorkItemId, right: WorkItemId): number {
  const leftNum = /^\d+$/u.test(left) ? Number.parseInt(left, 10) : Number.NaN;
  const rightNum = /^\d+$/u.test(right)
    ? Number.parseInt(right, 10)
    : Number.NaN;
  if (Number.isSafeInteger(leftNum) && Number.isSafeInteger(rightNum)) {
    return leftNum - rightNum;
  }
  return left.localeCompare(right);
}

/** Deduplicate candidates by `workItemId`, keeping highest-priority / explicit dispatch entry. */
export function deduplicateAdmissionCandidates(
  candidates: readonly AdmissionCandidateInput[],
): readonly AdmissionCandidateInput[] {
  const byId = new Map<WorkItemId, AdmissionCandidateInput>();
  for (const candidate of candidates) {
    const existing = byId.get(candidate.workItemId);
    if (existing === undefined) {
      byId.set(candidate.workItemId, candidate);
      continue;
    }
    const existingPriority = PRIORITY_RANK[existing.priority ?? "none"] ?? 4;
    const nextPriority = PRIORITY_RANK[candidate.priority ?? "none"] ?? 4;
    if (candidate.explicitManualDispatch || nextPriority < existingPriority) {
      byId.set(candidate.workItemId, candidate);
    }
  }
  return [...byId.values()];
}

/** Return true if any label matches configured CONWIP bypass tags. */
export function hasBypassTag(
  labels: readonly string[],
  bypassTags: readonly string[],
): boolean {
  if (bypassTags.length === 0) return false;
  const lowerTags = new Set(bypassTags.map((t) => t.trim().toLowerCase()));
  return labels.some((label) => lowerTags.has(label.trim().toLowerCase()));
}

function matchesTargetScope(
  candidate: AdmissionCandidateInput,
  targetsFilter: readonly string[],
  scopeFilter: string,
): boolean {
  if (targetsFilter.length === 0 && scopeFilter === "") return true;
  const candidateTargets = (candidate.targets ?? []).map((t) =>
    t.trim().toLowerCase(),
  );
  const candidateLabels = (candidate.labels ?? []).map((l) =>
    l.trim().toLowerCase(),
  );
  if (targetsFilter.length > 0) {
    const matchedTarget = targetsFilter.some((target) => {
      const needle = target.trim().toLowerCase();
      return (
        candidateTargets.some(
          (ct) => ct === needle || ct.startsWith(`${needle}/`),
        ) || candidateLabels.some((lbl) => lbl === `target:${needle}`)
      );
    });
    if (!matchedTarget) return false;
  }
  if (scopeFilter === "") return true;
  const scopeNeedle = scopeFilter.trim().toLowerCase();
  return (
    candidateTargets.some((ct) => ct.includes(scopeNeedle)) ||
    candidateLabels.some(
      (lbl) => lbl === scopeNeedle || lbl === `scope:${scopeNeedle}`,
    )
  );
}

function isCandidateReady(
  candidate: AdmissionCandidateInput,
  readyLabels: readonly string[],
): boolean {
  if (candidate.explicitManualDispatch) return true;
  if (candidate.ready !== undefined) return Boolean(candidate.ready);
  if (candidate.workStatus?.trim().toLowerCase() === "agent-ready") return true;
  if (readyLabels.length === 0) return true;
  const labelSet = new Set(
    (candidate.labels ?? []).map((l) => l.trim().toLowerCase()),
  );
  return readyLabels.some((r) => labelSet.has(r.trim().toLowerCase()));
}

function hasCooldownActive(
  candidate: AdmissionCandidateInput,
  nowMs: number,
): boolean {
  if (!candidate.cooldownUntilIso || !Number.isFinite(nowMs)) return false;
  const untilMs = Date.parse(candidate.cooldownUntilIso);
  return Number.isFinite(untilMs) && untilMs > nowMs;
}

/** Deterministically sort candidates by dispatch, bypass tag, priority, and numeric ID. */
export function sortAdmissionCandidates(
  candidates: readonly AdmissionCandidateInput[],
  bypassTags: readonly string[],
): readonly AdmissionCandidateInput[] {
  return [...candidates].sort((left, right) => {
    const leftManual = left.explicitManualDispatch ? 0 : 1;
    const rightManual = right.explicitManualDispatch ? 0 : 1;
    if (leftManual !== rightManual) return leftManual - rightManual;
    const leftBypass = hasBypassTag(left.labels ?? [], bypassTags) ? 0 : 1;
    const rightBypass = hasBypassTag(right.labels ?? [], bypassTags) ? 0 : 1;
    if (leftBypass !== rightBypass) return leftBypass - rightBypass;
    const leftPrio = PRIORITY_RANK[left.priority ?? "none"] ?? 4;
    const rightPrio = PRIORITY_RANK[right.priority ?? "none"] ?? 4;
    if (leftPrio !== rightPrio) return leftPrio - rightPrio;
    return compareWorkItemIds(left.workItemId, right.workItemId);
  });
}

/** Classify any pre-capacity blocker (`closed`, `claimed-active`, `skipped-hold`, `blocked-dependency`, `outside-scope`, `not-ready`). */
export function classifyPreCapacityRejection(params: {
  readonly candidate: AdmissionCandidateInput;
  readonly policy: ResolvedAutomationConfig["workAdmission"];
  readonly openIds: ReadonlySet<WorkItemId>;
  readonly prWorkIds: ReadonlySet<WorkItemId>;
  readonly claimedIds: ReadonlySet<WorkItemId>;
  readonly targetsFilter: readonly string[];
  readonly scopeFilter: string;
  readonly readyLabels: readonly string[];
  readonly holdLabels: readonly string[] | undefined;
  readonly nowMs: number;
}): {
  readonly state: WorkAdmissionState;
  readonly reasonCode: AdmissionReasonCode;
} | null {
  const { candidate } = params;
  const labels = candidate.labels ?? [];
  if (!params.policy.enabled && !candidate.explicitManualDispatch) {
    return { state: "closed", reasonCode: "admission-disabled" };
  }
  if (candidate.state !== "open") {
    return { state: "closed", reasonCode: "item-closed" };
  }
  if (
    candidate.activePullRequestExists ||
    params.prWorkIds.has(candidate.workItemId)
  ) {
    return { state: "claimed-active", reasonCode: "active-open-pr" };
  }
  if (candidate.alreadyClaimed || params.claimedIds.has(candidate.workItemId)) {
    return { state: "claimed-active", reasonCode: "already-claimed" };
  }
  if (hasHumanHoldLabel(labels, params.holdLabels)) {
    return { state: "skipped-hold", reasonCode: "human-hold" };
  }
  if (hasCooldownActive(candidate, params.nowMs)) {
    return { state: "skipped-hold", reasonCode: "active-cooldown" };
  }
  const unresolvedDeps = (candidate.blockedByIds ?? []).some(
    (dep) => dep !== candidate.workItemId && params.openIds.has(dep),
  );
  if ((candidate.blockedByCount ?? 0) > 0 || unresolvedDeps) {
    return {
      state: "blocked-dependency",
      reasonCode: "blocked-by-dependency",
    };
  }
  if (
    !matchesTargetScope(candidate, params.targetsFilter, params.scopeFilter)
  ) {
    return { state: "outside-scope", reasonCode: "outside-target-scope" };
  }
  if (!isCandidateReady(candidate, params.readyLabels)) {
    return { state: "not-ready", reasonCode: "missing-ready-status" };
  }
  return null;
}
