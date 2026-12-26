import type { ResolvedAutomationConfig, WorkItemId } from "#shared/kernel/index.ts";
import { PRIORITY_RANK } from "#shared/work-tracking/index.ts";

import type {
  AdmissionCandidateInput,
  AdmissionReasonCode,
  WorkAdmissionState,
} from "./admission-types.ts";
import { evaluateWorkEligibility } from "./work-eligibility.ts";

function compareWorkItemIds(left: WorkItemId, right: WorkItemId): number {
  const leftNum = /^\d+$/u.test(left) ? Number.parseInt(left, 10) : Number.NaN;
  const rightNum = /^\d+$/u.test(right) ? Number.parseInt(right, 10) : Number.NaN;
  if (Number.isSafeInteger(leftNum) && Number.isSafeInteger(rightNum)) {
    return leftNum - rightNum;
  }
  return left.localeCompare(right);
}

function priorityRank(candidate: AdmissionCandidateInput): number {
  return PRIORITY_RANK[candidate.priority ?? "none"] ?? PRIORITY_RANK.none;
}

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
    if (candidate.explicitManualDispatch || priorityRank(candidate) < priorityRank(existing)) {
      byId.set(candidate.workItemId, candidate);
    }
  }
  return [...byId.values()];
}

function hasAnyLabel(labels: readonly string[], wanted: readonly string[]): boolean {
  if (wanted.length === 0) return false;
  const wantedSet = new Set(wanted.map((w) => w.trim().toLowerCase()));
  return labels.some((label) => wantedSet.has(label.trim().toLowerCase()));
}

export function hasBypassTag(labels: readonly string[], bypassTags: readonly string[]): boolean {
  return hasAnyLabel(labels, bypassTags);
}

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
    const leftPrio = priorityRank(left);
    const rightPrio = priorityRank(right);
    if (leftPrio !== rightPrio) return leftPrio - rightPrio;
    return compareWorkItemIds(left.workItemId, right.workItemId);
  });
}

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
  const decision = evaluateWorkEligibility(params.candidate, {
    policy: params.policy,
    openIds: params.openIds,
    prWorkIds: params.prWorkIds,
    claimedIds: params.claimedIds,
    targetsFilter: params.targetsFilter,
    scopeFilter: params.scopeFilter,
    readyLabels: params.readyLabels,
    holdLabels: params.holdLabels,
    nowMs: params.nowMs,
  });
  return decision.eligible ? null : { state: decision.state, reasonCode: decision.reasonCode };
}
