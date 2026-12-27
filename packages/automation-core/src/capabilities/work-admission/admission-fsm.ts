import type { StageReport, WorkItemId } from "#shared/kernel/index.ts";
import { renderStageStepSummary } from "#shared/presentation/index.ts";

import {
  classifyPreCapacityRejection,
  deduplicateAdmissionCandidates,
  hasBypassTag,
  sortAdmissionCandidates,
} from "./admission-filters.ts";
import {
  ADMISSION_REASON_CODES,
  type AdmissionActiveWorkInput,
  type AdmissionCandidateInput,
  type AdmissionOpenPrInput,
  type AdmissionPriority,
  type AdmissionReasonCode,
  type EvaluateWorkAdmissionInput,
  resolveOccupiedState,
  WORK_ADMISSION_STATES,
  type WorkAdmissionDecision,
  type WorkAdmissionFsmResult,
  type WorkAdmissionState,
} from "./admission-types.ts";
import {
  ADMISSION_ACTIVE_WORK_STATUSES,
  ADMISSION_SOURCE_WORK_STATUS,
  ADMISSION_TARGET_WORK_STATUS,
  evaluateWorkEligibility,
} from "./work-eligibility.ts";

const ACTIVE_STATUS_SET = new Set<string>(ADMISSION_ACTIVE_WORK_STATUSES);

export {
  ADMISSION_REASON_CODES,
  type AdmissionActiveWorkInput,
  type AdmissionCandidateInput,
  type AdmissionOpenPrInput,
  type AdmissionPriority,
  type AdmissionReasonCode,
  type EvaluateWorkAdmissionInput,
  WORK_ADMISSION_STATES,
  type WorkAdmissionDecision,
  type WorkAdmissionFsmResult,
  type WorkAdmissionState,
};

function isQueuedCandidateCountedInOccupancy(
  candidate: AdmissionCandidateInput,
  status: string,
  input: EvaluateWorkAdmissionInput,
  openIds: ReadonlySet<WorkItemId>,
  nowMs: number,
): boolean {
  if (status !== ADMISSION_TARGET_WORK_STATUS) return true;
  const decision = evaluateWorkEligibility(candidate, {
    policy: {
      ...input.policy,
      enabled: true,
      requiredWorkStatus: ADMISSION_TARGET_WORK_STATUS,
    },
    openIds,
    readyLabels: [ADMISSION_TARGET_WORK_STATUS],
    holdLabels: input.holdLabels,
    nowMs,
  });
  return decision.eligible;
}

function collectExistingActiveIds(activeWork: readonly AdmissionActiveWorkInput[]): Set<string> {
  const existingIds = new Set<string>();
  for (const entry of activeWork) {
    if (entry.workItemId) existingIds.add(String(entry.workItemId));
    else if (entry.issueNumber !== undefined && entry.issueNumber > 0) {
      existingIds.add(String(entry.issueNumber));
    }
  }
  return existingIds;
}

function collectActiveWorkWithQueuedStatus(
  input: EvaluateWorkAdmissionInput,
  requiredWorkStatus: string,
): readonly AdmissionActiveWorkInput[] {
  const activeWork = input.activeWork ?? [];
  if (requiredWorkStatus !== ADMISSION_SOURCE_WORK_STATUS) {
    return activeWork;
  }
  const existingIds = collectExistingActiveIds(activeWork);
  const openIds = new Set(
    input.candidates.filter((c) => c.state === "open").map((c) => c.workItemId),
  );
  const nowMs = input.nowIso ? Date.parse(input.nowIso) : Number.NaN;
  const merged: AdmissionActiveWorkInput[] = [...activeWork];
  for (const candidate of input.candidates) {
    if (candidate.state !== "open" || candidate.explicitManualDispatch) continue;
    const status = candidate.workStatus?.trim().toLowerCase() ?? "";
    if (!ACTIVE_STATUS_SET.has(status) || existingIds.has(String(candidate.workItemId))) continue;
    if (!isQueuedCandidateCountedInOccupancy(candidate, status, input, openIds, nowMs)) continue;
    existingIds.add(String(candidate.workItemId));
    merged.push({ workItemId: candidate.workItemId });
  }
  return merged;
}

function partitionCandidates(params: {
  readonly input: EvaluateWorkAdmissionInput;
  readonly requiredWorkStatus: string;
  readonly prWorkIds: ReadonlySet<WorkItemId>;
  readonly claimedIds: ReadonlySet<WorkItemId>;
}): {
  readonly runnable: readonly AdmissionCandidateInput[];
  readonly decisions: WorkAdmissionDecision[];
} {
  const unique = deduplicateAdmissionCandidates(params.input.candidates);
  const openIds = new Set(unique.filter((c) => c.state === "open").map((c) => c.workItemId));
  const nowMs = params.input.nowIso ? Date.parse(params.input.nowIso) : Number.NaN;
  const sorted = sortAdmissionCandidates(unique, params.input.policy.bypassTags);
  const effectivePolicy = {
    ...params.input.policy,
    requiredWorkStatus: params.requiredWorkStatus,
  };
  const runnable: AdmissionCandidateInput[] = [];
  const decisions: WorkAdmissionDecision[] = [];
  for (const candidate of sorted) {
    const rejection = classifyPreCapacityRejection({
      candidate,
      policy: effectivePolicy,
      openIds,
      prWorkIds: params.prWorkIds,
      claimedIds: params.claimedIds,
      targetsFilter: params.input.targetsFilter ?? [],
      scopeFilter: params.input.scopeFilter ?? "",
      readyLabels: params.input.readyLabels ?? [params.requiredWorkStatus],
      holdLabels: params.input.holdLabels,
      nowMs,
    });
    if (rejection !== null) {
      decisions.push({
        workItemId: candidate.workItemId,
        state: rejection.state,
        reasonCode: rejection.reasonCode,
        urgentBypass: hasBypassTag(candidate.labels ?? [], params.input.policy.bypassTags),
        priority: candidate.priority ?? "none",
      });
      continue;
    }
    runnable.push(candidate);
  }
  return { runnable, decisions };
}

function tryAssignSingleSlot(params: {
  readonly candidate: AdmissionCandidateInput;
  readonly occupiedCount: number;
  readonly activeSlots: number;
  readonly effectiveLowWater: number;
  readonly effectiveHighWater: number;
  readonly bypassGranted: boolean;
  readonly bypassTags: readonly string[];
  readonly occupiedSlots: Set<string>;
  readonly slotPool: readonly string[];
}): {
  readonly decision: WorkAdmissionDecision;
  readonly admitted: boolean;
  readonly usedBypass: boolean;
} {
  const isManual = Boolean(params.candidate.explicitManualDispatch);
  const isBypass = hasBypassTag(params.candidate.labels ?? [], params.bypassTags);
  const canFillStandard =
    params.activeSlots < params.effectiveHighWater &&
    (isManual || params.occupiedCount <= params.effectiveLowWater);
  const canFillBypass =
    isBypass && !params.bypassGranted && params.activeSlots < params.effectiveHighWater + 1;
  const defer = (reasonCode: AdmissionReasonCode) => ({
    admitted: false,
    usedBypass: false,
    decision: {
      workItemId: params.candidate.workItemId,
      state: "deferred-conwip" as const,
      reasonCode,
      urgentBypass: isBypass,
      priority: params.candidate.priority ?? "none",
    },
  });
  if (!canFillStandard && !canFillBypass) {
    const reasonCode: AdmissionReasonCode =
      params.occupiedCount > params.effectiveLowWater &&
      params.activeSlots < params.effectiveHighWater
        ? "conwip-above-low-water"
        : "conwip-ceiling-reached";
    return defer(reasonCode);
  }
  const nextSlot = params.slotPool.find((slot) => !params.occupiedSlots.has(slot));
  if (nextSlot === undefined) {
    return defer("no-free-slot");
  }
  params.occupiedSlots.add(nextSlot);
  const reasonCode: AdmissionReasonCode = isManual
    ? "admitted-explicit-dispatch"
    : canFillStandard
      ? "admitted-conwip-slot"
      : "admitted-urgent-bypass";
  return {
    admitted: true,
    usedBypass: !canFillStandard,
    decision: {
      workItemId: params.candidate.workItemId,
      state: "admitted",
      reasonCode,
      slotId: nextSlot,
      urgentBypass: isBypass,
      priority: params.candidate.priority ?? "none",
    },
  };
}

function assignConwipSlots(params: {
  readonly runnable: readonly AdmissionCandidateInput[];
  readonly decisions: WorkAdmissionDecision[];
  readonly occupiedCount: number;
  readonly effectiveLowWater: number;
  readonly effectiveHighWater: number;
  readonly bypassTags: readonly string[];
  readonly occupiedSlots: Set<string>;
  readonly slotPool: readonly string[];
}): {
  readonly admitted: WorkAdmissionDecision[];
  readonly activeSlots: number;
} {
  let activeSlots = params.occupiedCount;
  const admitted: WorkAdmissionDecision[] = [];
  let bypassGranted = false;

  for (const candidate of params.runnable) {
    const step = tryAssignSingleSlot({
      candidate,
      occupiedCount: params.occupiedCount,
      activeSlots,
      effectiveLowWater: params.effectiveLowWater,
      effectiveHighWater: params.effectiveHighWater,
      bypassGranted,
      bypassTags: params.bypassTags,
      occupiedSlots: params.occupiedSlots,
      slotPool: params.slotPool,
    });
    params.decisions.push(step.decision);
    if (step.admitted) {
      activeSlots += 1;
      admitted.push(step.decision);
      if (step.usedBypass) bypassGranted = true;
    }
  }
  return { admitted, activeSlots };
}

function summarizeAdmissionCounts(
  decisions: readonly WorkAdmissionDecision[],
): Record<WorkAdmissionState, number> {
  const counts: Record<WorkAdmissionState, number> = {
    admitted: 0,
    "claimed-active": 0,
    "blocked-dependency": 0,
    "skipped-hold": 0,
    "deferred-conwip": 0,
    "not-ready": 0,
    "outside-scope": 0,
    closed: 0,
  };
  for (const decision of decisions) {
    counts[decision.state] += 1;
  }
  return counts;
}

export function evaluateWorkAdmission(input: EvaluateWorkAdmissionInput): WorkAdmissionFsmResult {
  const highBase =
    input.maxConcurrent !== undefined && input.maxConcurrent > 0
      ? Math.trunc(input.maxConcurrent)
      : input.policy.highWater;
  const effectiveHighWater = Math.max(1, highBase);
  const effectiveLowWater = Math.min(
    effectiveHighWater,
    Math.max(0, Math.trunc(input.policy.lowWater)),
  );
  const requiredWorkStatus = (input.policy.requiredWorkStatus ?? ADMISSION_SOURCE_WORK_STATUS)
    .trim()
    .toLowerCase();
  const effectiveActiveWork = collectActiveWorkWithQueuedStatus(input, requiredWorkStatus);
  const slotPool = Array.from({ length: effectiveHighWater + 1 }, (_, i) => `slot-${i + 1}`);
  const occupied = resolveOccupiedState(
    input.openPullRequests ?? [],
    effectiveActiveWork,
    input.claimedWorkItemIds ?? [],
    slotPool,
    input.repository,
  );
  const band: WorkAdmissionFsmResult["band"] =
    occupied.occupiedCount <= effectiveLowWater
      ? "below-low"
      : occupied.occupiedCount >= effectiveHighWater
        ? "above-high"
        : "in-band";

  const { runnable, decisions } = partitionCandidates({
    input,
    requiredWorkStatus,
    prWorkIds: occupied.prWorkIds,
    claimedIds: occupied.claimedIds,
  });
  const { admitted, activeSlots } = assignConwipSlots({
    runnable,
    decisions,
    occupiedCount: occupied.occupiedCount,
    effectiveLowWater,
    effectiveHighWater,
    bypassTags: input.policy.bypassTags,
    occupiedSlots: occupied.occupiedSlots,
    slotPool,
  });
  const countsByState = summarizeAdmissionCounts(decisions);
  const report: StageReport = Object.freeze({
    stageId: "work-admission",
    status: input.policy.enabled ? "pass" : "skip",
    summary:
      admitted.length > 0
        ? `Admitted ${admitted.length} work item(s) (${band}, ${activeSlots}/${effectiveHighWater} slots)`
        : `0 work item(s) admitted (${band}, ${occupied.occupiedCount}/${effectiveHighWater} active)`,
    metrics: Object.freeze({
      band,
      occupiedSlots: occupied.occupiedCount,
      highWater: effectiveHighWater,
      admittedCount: admitted.length,
      deferredConwip: countsByState["deferred-conwip"],
      blockedDependency: countsByState["blocked-dependency"],
      claimedActive: countsByState["claimed-active"],
    }),
  });
  return {
    band,
    effectiveLowWater,
    effectiveHighWater,
    occupiedCount: occupied.occupiedCount,
    openWorkPrCount: (input.openPullRequests ?? []).length,
    remainingCapacity: Math.max(0, effectiveHighWater - activeSlots),
    admitted,
    decisions,
    countsByState,
    admittedWorkItemIds: admitted.map((d) => d.workItemId),
    report,
    summaryMarkdown: renderStageStepSummary(report),
  };
}
