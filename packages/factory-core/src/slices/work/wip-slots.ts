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
  readonly maxConcurrent?: number;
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
 */
export function allocateWipSlots({
  candidates,
  activeWork,
  maxConcurrent = DEFAULT_MAX_CONCURRENT,
  conwip = { enabled: true, lowWater: 10, highWater: 25, bypassLabels: [] },
}: AllocateWipSlotsParams): WipAllocationResult {
  const safeMax = Math.max(1, Math.trunc(maxConcurrent));
  const activeIssues = new Set(activeWork.map((item) => item.issueNumber));
  const usedSlots = new Set<string>();
  for (const item of activeWork) {
    if (typeof item.slotId === "string" && item.slotId.trim() !== "") {
      usedSlots.add(item.slotId);
    }
  }
  const availableSlots = Math.max(0, safeMax - activeWork.length);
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
        !activeIssues.has(issue.number) &&
        (issue.blockedByCount ?? 0) === 0,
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
    activeCount: activeWork.length,
    maxConcurrent: safeMax,
    availableSlots,
    saturated: availableSlots === 0,
    conwipState: conwipPlan.state,
  });
}
