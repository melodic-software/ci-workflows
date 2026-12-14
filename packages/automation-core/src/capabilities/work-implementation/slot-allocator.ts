import { asWorkItemId, type WorkItemId } from "#shared/kernel/index.ts";
import { hasHumanHoldLabel } from "#shared/work-tracking/index.ts";
import {
  classifyOpenPullRequestsForWip,
  type OpenWorkPullRequestInfo,
  type WipClassificationResult,
} from "./open-pr-classifier.ts";

export {
  classifyOpenPullRequestsForWip,
  type OpenWorkPullRequestInfo,
  type WipClassificationResult,
};

export interface ActiveWipWorkEntry {
  readonly workItemId?: WorkItemId;
  readonly issueNumber?: number;
  readonly slotId?: string;
}

export interface WipCandidateWorkItem {
  readonly workItemId: WorkItemId;
  readonly state: "open" | "closed";
  readonly labels: readonly string[];
  readonly workStatus?: string;
  readonly ready?: boolean;
  readonly explicitManualDispatch?: boolean;
  readonly priority?: "critical" | "high" | "medium" | "low" | "none";
  readonly blockedByCount?: number;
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

const PRIORITY_RANK: Readonly<Record<string, number>> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  none: 4,
};

function isCandidateReady(
  candidate: WipCandidateWorkItem,
  readyLabels?: readonly string[],
): boolean {
  if (candidate.explicitManualDispatch === true) {
    return true;
  }
  if (candidate.ready === true) {
    return true;
  }
  if (candidate.ready === false) {
    return false;
  }
  if (candidate.workStatus?.trim().toLowerCase() === "agent-ready") {
    return true;
  }
  const requiredReady = readyLabels ?? ["agent-ready"];
  if (requiredReady.length === 0) {
    return true;
  }
  const lowerLabels = new Set(
    candidate.labels.map((label) => label.trim().toLowerCase()),
  );
  return requiredReady.some((label) => lowerLabels.has(label.toLowerCase()));
}

function resolveActiveEntryWorkId(
  entry: ActiveWipWorkEntry,
): WorkItemId | undefined {
  if (entry.workItemId !== undefined && entry.workItemId.trim().length > 0) {
    return entry.workItemId;
  }
  if (
    entry.issueNumber !== undefined &&
    Number.isInteger(entry.issueNumber) &&
    entry.issueNumber > 0
  ) {
    return asWorkItemId(String(entry.issueNumber));
  }
  return undefined;
}

function sortCandidatesByPriority(
  candidates: readonly WipCandidateWorkItem[],
): readonly WipCandidateWorkItem[] {
  return [...candidates].sort((left, right) => {
    const leftManual = left.explicitManualDispatch === true ? 0 : 1;
    const rightManual = right.explicitManualDispatch === true ? 0 : 1;
    if (leftManual !== rightManual) {
      return leftManual - rightManual;
    }
    const leftRank = PRIORITY_RANK[left.priority ?? "none"] ?? 4;
    const rightRank = PRIORITY_RANK[right.priority ?? "none"] ?? 4;
    return leftRank - rightRank;
  });
}

function reserveActiveSlotEntry(
  entry: ActiveWipWorkEntry,
  wipState: WipClassificationResult,
  occupied: Set<string>,
  claimedItems: Set<string>,
): { deltaAdditional: number } {
  const workId = resolveActiveEntryWorkId(entry);
  const slotId = entry.slotId?.trim() || undefined;
  if (workId !== undefined) {
    claimedItems.add(workId);
    if (wipState.unnamedAutonomousWorkItemIds.has(workId)) {
      if (slotId !== undefined && !occupied.has(slotId)) {
        occupied.add(slotId);
        return { deltaAdditional: -1 };
      }
      return { deltaAdditional: 0 };
    }
    if (wipState.autonomousWorkItemIds.has(workId)) {
      return { deltaAdditional: 0 };
    }
  }
  if (slotId !== undefined && !occupied.has(slotId)) {
    occupied.add(slotId);
    return { deltaAdditional: 0 };
  }
  return { deltaAdditional: 1 };
}

function reservePreexistingSlots(
  boundedPool: readonly string[],
  wipState: WipClassificationResult,
  activeWork: readonly ActiveWipWorkEntry[],
  claimedItems: Set<string>,
): { occupied: Set<string>; overflowSlots: number } {
  let occupied = new Set(wipState.occupiedSlotIds);
  let additionalSlots = wipState.unnamedAutonomousCount;

  for (const entry of activeWork) {
    const { deltaAdditional } = reserveActiveSlotEntry(
      entry,
      wipState,
      occupied,
      claimedItems,
    );
    additionalSlots = Math.max(0, additionalSlots + deltaAdditional);
  }

  let overflowSlots = 0;
  for (let index = 0; index < additionalSlots; index += 1) {
    const claim = claimNextSlotId(boundedPool, occupied);
    if (claim.claimedSlotId === undefined) {
      overflowSlots += 1;
      continue;
    }
    occupied = new Set(claim.nextOccupiedSlotIds);
  }
  return { occupied, overflowSlots };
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
  if ((candidate.blockedByCount ?? 0) > 0) {
    return "blocked";
  }
  if (!isCandidateReady(candidate, options.readyLabels)) {
    return "missing-ready-label";
  }
  return undefined;
}

/** Allocate available CONWIP slots purely across ordered candidate work items. */
export function allocateWipSlots(input: {
  readonly candidates: readonly WipCandidateWorkItem[];
  readonly openPullRequests: readonly OpenWorkPullRequestInfo[];
  readonly activeWork?: readonly ActiveWipWorkEntry[];
  readonly claimedWorkItemIds?: readonly WorkItemId[];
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

  const claimedItems = new Set(wipState.claimedWorkItemIds);
  for (const claimedId of input.claimedWorkItemIds ?? []) {
    claimedItems.add(claimedId);
  }
  const reserved = reservePreexistingSlots(
    boundedPool,
    wipState,
    input.activeWork ?? [],
    claimedItems,
  );
  let occupied = reserved.occupied;
  const allocations: AllocatedWipSlot[] = [];
  const skipped: Record<string, string> = {};

  for (const candidate of sortCandidatesByPriority(input.candidates)) {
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
    if (occupied.size + reserved.overflowSlots >= limit) {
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
