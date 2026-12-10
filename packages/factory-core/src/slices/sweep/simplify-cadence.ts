/**
 * Pure evaluator for configurable `/simplify` cadence triggers:
 * - `pre-review`: runs before PR review (never triggers post-merge batch sweep).
 * - `post-merge-count`: triggers post-merge batch sweep every `everyMerges` merges.
 * - `post-merge-interval`: triggers post-merge batch sweep when `intervalHours` have elapsed
 *   since `lastSweepTimestampIso` AND at least 1 merge occurred since the last sweep.
 */

import type { SimplifyTrigger } from "../../shared/types.ts";

export interface SimplifyCheckpoint {
  readonly headSha: string;
  readonly status: string;
  readonly recordedAt?: string;
}

export interface SimplifyCadenceInput {
  readonly trigger?: SimplifyTrigger;
  readonly everyMerges?: number;
  readonly intervalHours?: number;
  readonly mergesSinceSweep: number;
  readonly lastSweepTimestampIso?: string | null;
  readonly nowIso?: string;
  readonly hasOpenSweepPr?: boolean;
  readonly headSha?: string;
  readonly lastCheckpoint?: SimplifyCheckpoint | null;
}

export interface SimplifyCadenceDecision {
  readonly shouldRunPostMerge: boolean;
  readonly preReviewEnabled: boolean;
  readonly trigger: SimplifyTrigger;
  readonly reason: string;
  readonly elapsedHours: number | null;
}

/**
 * Evaluate whether a post-merge `/simplify` batch sweep should run now.
 */
export function evaluateSimplifyCadence(
  input: SimplifyCadenceInput,
): SimplifyCadenceDecision {
  const trigger: SimplifyTrigger = input.trigger ?? "post-merge-count";
  const everyMerges =
    typeof input.everyMerges === "number" && input.everyMerges >= 1
      ? Math.floor(input.everyMerges)
      : 15;
  const intervalHours =
    typeof input.intervalHours === "number" && input.intervalHours >= 1
      ? Math.floor(input.intervalHours)
      : 24;
  const merges =
    typeof input.mergesSinceSweep === "number" && input.mergesSinceSweep >= 0
      ? Math.floor(input.mergesSinceSweep)
      : 0;

  if (input.hasOpenSweepPr === true) {
    return Object.freeze({
      shouldRunPostMerge: false,
      preReviewEnabled: trigger === "pre-review",
      trigger,
      reason: "open-sweep-pr-exists",
      elapsedHours: null,
    });
  }

  if (trigger === "pre-review") {
    return Object.freeze({
      shouldRunPostMerge: false,
      preReviewEnabled: true,
      trigger,
      reason: "pre-review-cadence-active",
      elapsedHours: null,
    });
  }

  const headSha = String(input.headSha ?? "")
    .trim()
    .toLowerCase();
  const cpHead = String(input.lastCheckpoint?.headSha ?? "")
    .trim()
    .toLowerCase();
  const cpStatus = String(input.lastCheckpoint?.status ?? "")
    .trim()
    .toLowerCase();
  if (
    headSha !== "" &&
    cpHead !== "" &&
    headSha === cpHead &&
    (cpStatus === "max-turns" || cpStatus === "failed" || cpStatus === "clean")
  ) {
    return Object.freeze({
      shouldRunPostMerge: false,
      preReviewEnabled: false,
      trigger,
      reason: `checkpoint-${cpStatus}-same-head`,
      elapsedHours: null,
    });
  }

  if (trigger === "post-merge-count") {
    const due = merges >= everyMerges;
    return Object.freeze({
      shouldRunPostMerge: due,
      preReviewEnabled: false,
      trigger,
      reason: due
        ? `merge-count-reached:${String(merges)}/${String(everyMerges)}`
        : `below-merge-threshold:${String(merges)}/${String(everyMerges)}`,
      elapsedHours: null,
    });
  }

  if (merges < 1) {
    return Object.freeze({
      shouldRunPostMerge: false,
      preReviewEnabled: false,
      trigger,
      reason: "no-merges-since-last-sweep",
      elapsedHours: null,
    });
  }

  const nowMs = Date.parse(input.nowIso ?? new Date().toISOString());
  const lastMs =
    typeof input.lastSweepTimestampIso === "string" &&
    input.lastSweepTimestampIso.trim() !== ""
      ? Date.parse(input.lastSweepTimestampIso)
      : Number.NaN;

  if (Number.isNaN(nowMs)) {
    return Object.freeze({
      shouldRunPostMerge: false,
      preReviewEnabled: false,
      trigger,
      reason: "invalid-now-timestamp",
      elapsedHours: null,
    });
  }

  if (Number.isNaN(lastMs)) {
    return Object.freeze({
      shouldRunPostMerge: true,
      preReviewEnabled: false,
      trigger,
      reason: "no-prior-sweep-recorded",
      elapsedHours: null,
    });
  }

  const elapsedHours = Math.max(0, (nowMs - lastMs) / 3_600_000);
  const due = elapsedHours >= intervalHours;
  return Object.freeze({
    shouldRunPostMerge: due,
    preReviewEnabled: false,
    trigger,
    reason: due
      ? `interval-elapsed:${elapsedHours.toFixed(1)}h/${String(intervalHours)}h`
      : `interval-not-elapsed:${elapsedHours.toFixed(1)}h/${String(intervalHours)}h`,
    elapsedHours: Number(elapsedHours.toFixed(2)),
  });
}
