import type { SimplifyTrigger } from "../../shared/types.js";

export declare function evaluateSimplifyCadence(input: {
  readonly trigger?: SimplifyTrigger;
  readonly everyMerges?: number;
  readonly intervalHours?: number;
  readonly mergesSinceSweep: number;
  readonly lastSweepTimestampIso?: string | null;
  readonly nowIso?: string;
  readonly hasOpenSweepPr?: boolean;
}): {
  readonly shouldRunPostMerge: boolean;
  readonly preReviewEnabled: boolean;
  readonly trigger: SimplifyTrigger;
  readonly reason: string;
  readonly elapsedHours: number | null;
};
