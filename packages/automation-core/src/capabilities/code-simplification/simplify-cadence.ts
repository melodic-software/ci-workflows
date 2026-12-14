import type { ResolvedAutomationConfig } from "#shared/kernel/index.ts";

export interface SimplifyCadenceInput {
  readonly policy: ResolvedAutomationConfig["simplification"];
  readonly mergesSinceLastRun: number;
  readonly commitsSinceLastRun: number;
  readonly hoursSinceLastRun: number;
  readonly hasPriorRun?: boolean;
  readonly preReviewRequested?: boolean;
}

export interface SimplifyCadenceDecision {
  readonly due: boolean;
  readonly triggerMatched:
    | ResolvedAutomationConfig["simplification"]["trigger"]
    | "cadence";
  readonly remainingBeforeTrigger: number;
  readonly reason: string;
}

export interface SimplifyCandidateFile {
  readonly path: string;
  readonly lineDelta: number;
  readonly complexityScore: number;
}

export interface SimplifyPlanResult {
  readonly targetPaths: readonly string[];
  readonly skippedPaths: readonly string[];
  readonly totalSelectedDelta: number;
}

/**
 * Evaluate whether periodic code simplification is due according to the
 * configured `commit-count`, `merge-count`, `interval-hours`, or `pre-review` trigger.
 */
export function evaluateSimplifyCadence(
  input: SimplifyCadenceInput,
): SimplifyCadenceDecision {
  if (input.policy.trigger === "pre-review") {
    const due = Boolean(input.preReviewRequested);
    return {
      due,
      triggerMatched: "pre-review",
      remainingBeforeTrigger: due ? 0 : 1,
      reason: due
        ? "Pre-review simplification requested for branch"
        : "Waiting for pre-review simplification point",
    };
  }
  const { kind, threshold } = input.policy.cadence;
  const safeThreshold = Math.max(1, Math.trunc(threshold));
  if (kind === "commit-count") {
    const remaining = Math.max(0, safeThreshold - input.commitsSinceLastRun);
    return {
      due: remaining === 0,
      triggerMatched: "cadence",
      remainingBeforeTrigger: remaining,
      reason:
        remaining === 0
          ? `Commit cadence threshold (${safeThreshold}) reached`
          : `${remaining} commit(s) remaining before simplification`,
    };
  }
  if (kind === "interval-hours") {
    if (input.hasPriorRun === false) {
      return {
        due: true,
        triggerMatched: "cadence",
        remainingBeforeTrigger: 0,
        reason:
          "Initial interval-based simplification run (no prior run recorded)",
      };
    }
    const remaining = Math.max(0, safeThreshold - input.hoursSinceLastRun);
    return {
      due: remaining === 0,
      triggerMatched: "cadence",
      remainingBeforeTrigger: remaining,
      reason:
        remaining === 0
          ? `Interval threshold (${safeThreshold}h) elapsed`
          : `${remaining}h remaining before simplification`,
    };
  }
  const effectiveThreshold =
    input.policy.everyMerges > 0 ? input.policy.everyMerges : safeThreshold;
  const remaining = Math.max(0, effectiveThreshold - input.mergesSinceLastRun);
  return {
    due: remaining === 0,
    triggerMatched: input.policy.trigger,
    remainingBeforeTrigger: remaining,
    reason:
      remaining === 0
        ? `Merge cadence threshold (${effectiveThreshold}) reached`
        : `${remaining} merge(s) remaining before simplification`,
  };
}

/** Rank and bound simplification candidate files deterministically by complexity & delta. */
export function selectSimplifyTargets(
  candidates: readonly SimplifyCandidateFile[],
  maxFiles = 10,
): SimplifyPlanResult {
  const limit = Math.max(1, Math.trunc(maxFiles));
  const sorted = [...candidates].sort(
    (a, b) =>
      b.complexityScore - a.complexityScore || b.lineDelta - a.lineDelta,
  );
  const selected = sorted.slice(0, limit);
  const skipped = sorted.slice(limit);
  return {
    targetPaths: selected.map((c) => c.path),
    skippedPaths: skipped.map((c) => c.path),
    totalSelectedDelta: selected.reduce((sum, item) => sum + item.lineDelta, 0),
  };
}
