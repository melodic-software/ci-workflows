import type { WorkItemId } from "#shared/kernel/index.ts";
import { hasHumanHoldLabel } from "#shared/work-tracking/index.ts";

export interface OpenWorkPullRequestInfo {
  readonly number: number;
  readonly headRefName: string;
  readonly slotId?: string;
  readonly workItemId?: WorkItemId;
  readonly isDraft?: boolean;
}

export interface WipClassificationResult {
  readonly activePrNumbers: readonly number[];
  readonly occupiedSlotIds: ReadonlySet<string>;
  readonly activeWorkItemIds: ReadonlySet<string>;
}

export interface WipCandidateWorkItem {
  readonly workItemId: WorkItemId;
  readonly state: "open" | "closed";
  readonly labels: readonly string[];
  readonly alreadyClaimed?: boolean;
  readonly activePullRequestExists?: boolean;
}

export interface WipSlotClaimResult {
  readonly claimedSlotId: string | undefined;
  readonly nextOccupiedSlotIds: ReadonlySet<string>;
  readonly remainingCapacity: number;
}

export interface AllocatedWipSlot {
  readonly workItemId: WorkItemId;
  readonly slotId: string;
}

export interface AllocateWipSlotsResult {
  readonly allocations: readonly AllocatedWipSlot[];
  readonly skipped: Readonly<Record<string, string>>;
  readonly finalOccupiedSlotIds: ReadonlySet<string>;
}

function extractSlotIdFromBranch(headRefName: string): string | undefined {
  const match = /(?:^|\/)(slot-\d+)(?:\/|-|$)/i.exec(headRefName);
  return match?.[1]?.toLowerCase();
}

/**
 * Pure CQS-compliant slot claim: returns `{ claimedSlotId, nextOccupiedSlotIds }`
 * without mutating the caller's `occupiedSlotIds` set.
 */
export function claimNextSlotId(
  availableSlotIds: readonly string[],
  occupiedSlotIds: ReadonlySet<string>,
): WipSlotClaimResult {
  for (const slotId of availableSlotIds) {
    if (!occupiedSlotIds.has(slotId)) {
      const nextOccupiedSlotIds = new Set(occupiedSlotIds);
      nextOccupiedSlotIds.add(slotId);
      const remainingCapacity = availableSlotIds.filter(
        (candidate) => !nextOccupiedSlotIds.has(candidate),
      ).length;
      return {
        claimedSlotId: slotId,
        nextOccupiedSlotIds,
        remainingCapacity,
      };
    }
  }
  return {
    claimedSlotId: undefined,
    nextOccupiedSlotIds: new Set(occupiedSlotIds),
    remainingCapacity: 0,
  };
}

/** Classify currently open work pull requests to derive occupied slots and active work items. */
export function classifyOpenPullRequestsForWip(
  openPrs: readonly OpenWorkPullRequestInfo[],
): WipClassificationResult {
  const occupiedSlotIds = new Set<string>();
  const activeWorkItemIds = new Set<string>();
  const activePrNumbers: number[] = [];

  for (const pr of openPrs) {
    activePrNumbers.push(pr.number);
    const slot = pr.slotId ?? extractSlotIdFromBranch(pr.headRefName);
    if (slot !== undefined && slot.length > 0) {
      occupiedSlotIds.add(slot);
    }
    if (pr.workItemId !== undefined) {
      activeWorkItemIds.add(pr.workItemId);
    }
  }

  return {
    activePrNumbers,
    occupiedSlotIds,
    activeWorkItemIds,
  };
}

/** Return deterministic skip reason if a candidate work item cannot enter a WIP slot. */
export function getWipCandidateSkipReason(
  candidate: WipCandidateWorkItem,
  options: {
    readonly activeWorkItemIds: ReadonlySet<string>;
    readonly readyLabels?: readonly string[];
    readonly holdLabels?: readonly string[];
  },
): string | undefined {
  if (candidate.state !== "open") {
    return "closed";
  }
  if (hasHumanHoldLabel(candidate.labels, options.holdLabels)) {
    return "human-hold-label";
  }
  if (candidate.alreadyClaimed) {
    return "already-claimed";
  }
  if (
    candidate.activePullRequestExists ||
    options.activeWorkItemIds.has(candidate.workItemId)
  ) {
    return "active-open-pr";
  }
  const requiredReady = options.readyLabels ?? ["agent-ready"];
  const lowerLabels = new Set(
    candidate.labels.map((label) => label.trim().toLowerCase()),
  );
  if (
    requiredReady.length > 0 &&
    !requiredReady.some((label) => lowerLabels.has(label.toLowerCase()))
  ) {
    return "missing-ready-label";
  }
  return undefined;
}

/** Allocate available CONWIP slots purely across ordered candidate work items. */
export function allocateWipSlots(input: {
  readonly candidates: readonly WipCandidateWorkItem[];
  readonly openPullRequests: readonly OpenWorkPullRequestInfo[];
  readonly maxOpenWorkPullRequests: number;
  readonly availableSlotIds?: readonly string[];
  readonly readyLabels?: readonly string[];
  readonly holdLabels?: readonly string[];
}): AllocateWipSlotsResult {
  const limit = Math.max(0, Math.trunc(input.maxOpenWorkPullRequests));
  const pool =
    input.availableSlotIds ??
    Array.from({ length: limit }, (_, index) => `slot-${index + 1}`);
  const boundedPool = pool.slice(0, limit);
  const wipState = classifyOpenPullRequestsForWip(input.openPullRequests);

  let occupied = new Set(wipState.occupiedSlotIds);
  const claimedItems = new Set(wipState.activeWorkItemIds);
  const allocations: AllocatedWipSlot[] = [];
  const skipped: Record<string, string> = {};

  for (const candidate of input.candidates) {
    const skipReason = getWipCandidateSkipReason(candidate, {
      activeWorkItemIds: claimedItems,
      ...(input.readyLabels === undefined
        ? {}
        : { readyLabels: input.readyLabels }),
      ...(input.holdLabels === undefined
        ? {}
        : { holdLabels: input.holdLabels }),
    });
    if (skipReason !== undefined) {
      skipped[candidate.workItemId] = skipReason;
      continue;
    }
    if (occupied.size >= limit) {
      skipped[candidate.workItemId] = "conwip-limit-reached";
      continue;
    }
    const claim = claimNextSlotId(boundedPool, occupied);
    if (claim.claimedSlotId === undefined) {
      skipped[candidate.workItemId] = "no-free-slot";
      continue;
    }
    occupied = new Set(claim.nextOccupiedSlotIds);
    claimedItems.add(candidate.workItemId);
    allocations.push({
      workItemId: candidate.workItemId,
      slotId: claim.claimedSlotId,
    });
  }

  return {
    allocations,
    skipped,
    finalOccupiedSlotIds: occupied,
  };
}
