import type { ResolvedAutomationConfig } from "#shared/kernel/index.ts";
import {
  matchOutOfScopeProposal,
  type ScopeKnowledgeBase,
  sha256ShortHex,
} from "#shared/runtime/index.ts";

export interface ConwipReplenishmentInput {
  readonly openWorkPullRequests: number;
  readonly readyWorkItemsCount: number;
  readonly urgentBypassCount?: number;
  readonly policy: ResolvedAutomationConfig["workAdmission"];
}

export interface ConwipReplenishmentDecision {
  readonly shouldReplenish: boolean;
  readonly targetSlotsToFill: number;
  readonly urgentBypassTriggered: boolean;
  readonly reason: string;
}

export interface BufferedFindingInput {
  readonly title: string;
  readonly summary: string;
  readonly severity: "critical" | "high" | "medium" | "low" | "info";
  readonly path?: string;
  readonly ruleId?: string;
  readonly sourceCapability: string;
}

export interface AggregatedFindingEntry extends BufferedFindingInput {
  readonly fingerprint: string;
  readonly occurrenceCount: number;
}

export interface AggregatedFindingsBufferResult {
  readonly admittedFindings: readonly AggregatedFindingEntry[];
  readonly deferredOutOfScopeCount: number;
  readonly deduplicatedCount: number;
}

const SEVERITY_ORDER: Readonly<
  Record<BufferedFindingInput["severity"], number>
> = {
  critical: 5,
  high: 4,
  medium: 3,
  low: 2,
  info: 1,
};

/** Evaluate whether CONWIP low-water threshold calls for replenishing work slots. */
export function evaluateConwipReplenishment(
  input: ConwipReplenishmentInput,
): ConwipReplenishmentDecision {
  if (!input.policy.enabled) {
    return {
      shouldReplenish: false,
      targetSlotsToFill: 0,
      urgentBypassTriggered: false,
      reason: "Work admission disabled in configuration",
    };
  }
  const urgentBypassTriggered =
    (input.urgentBypassCount ?? 0) > 0 &&
    input.openWorkPullRequests < input.policy.highWater + 1;
  if (urgentBypassTriggered) {
    return {
      shouldReplenish: true,
      targetSlotsToFill: 1,
      urgentBypassTriggered: true,
      reason:
        "Urgent bypass-tagged work item requires immediate slot admission",
    };
  }
  if (input.readyWorkItemsCount <= 0) {
    return {
      shouldReplenish: false,
      targetSlotsToFill: 0,
      urgentBypassTriggered: false,
      reason: "No ready work items waiting in backlog",
    };
  }
  if (input.openWorkPullRequests > input.policy.lowWater) {
    return {
      shouldReplenish: false,
      targetSlotsToFill: 0,
      urgentBypassTriggered: false,
      reason: `Active work PRs (${input.openWorkPullRequests}) remain above lowWater (${input.policy.lowWater})`,
    };
  }
  const capacity = Math.max(
    0,
    input.policy.highWater - input.openWorkPullRequests,
  );
  const targetSlotsToFill = Math.min(capacity, input.readyWorkItemsCount);
  return {
    shouldReplenish: targetSlotsToFill > 0,
    targetSlotsToFill,
    urgentBypassTriggered: false,
    reason:
      targetSlotsToFill > 0
        ? `Refilling ${targetSlotsToFill} work slot(s) toward highWater (${input.policy.highWater})`
        : "CONWIP capacity already saturated",
  };
}

/** Deduplicate buffered sweep findings and suppress out-of-scope deferrals. */
export function aggregateBufferedFindings(
  findings: readonly BufferedFindingInput[],
  scopeKnowledgeBase?: ScopeKnowledgeBase,
): AggregatedFindingsBufferResult {
  const byFingerprint = new Map<string, AggregatedFindingEntry>();
  let deferredOutOfScopeCount = 0;
  let deduplicatedCount = 0;

  for (const item of findings) {
    if (scopeKnowledgeBase !== undefined) {
      const scopeCheck = matchOutOfScopeProposal(
        {
          title: item.title,
          summary: item.summary,
          ...(item.path === undefined ? {} : { paths: [item.path] }),
        },
        scopeKnowledgeBase,
      );
      if (scopeCheck.matched) {
        deferredOutOfScopeCount += 1;
        continue;
      }
    }
    const fingerprint = sha256ShortHex(
      `${item.ruleId ?? ""}|${item.path ?? ""}|${item.title.toLowerCase()}`,
      12,
    );
    const existing = byFingerprint.get(fingerprint);
    if (existing !== undefined) {
      deduplicatedCount += 1;
      byFingerprint.set(fingerprint, {
        ...existing,
        occurrenceCount: existing.occurrenceCount + 1,
      });
      continue;
    }
    byFingerprint.set(fingerprint, {
      ...item,
      fingerprint,
      occurrenceCount: 1,
    });
  }

  const admittedFindings = [...byFingerprint.values()].sort(
    (a, b) => SEVERITY_ORDER[b.severity] - SEVERITY_ORDER[a.severity],
  );
  return {
    admittedFindings,
    deferredOutOfScopeCount,
    deduplicatedCount,
  };
}
