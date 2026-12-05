/**
 * Wave 3.1 pull-based CONWIP replenishment (`L=10` / `H=25`), config-gated via `.factory.json`
 * so repos activate after the Wave 3.0 T25 gate. Human issues, `main`-red bugs, and
 * changelogs always bypass CONWIP backpressure.
 */

import type {
  ConwipBypassItem,
  ConwipReplenishmentPlan,
} from "./policy-types.ts";

export const DEFAULT_CONWIP_LOW_WATER = 10;
export const DEFAULT_CONWIP_HIGH_WATER = 25;
export const DEFAULT_CONWIP_BYPASS_LABELS: readonly string[] = Object.freeze([
  "main-red",
  "upstream-changelog",
  "changelog",
]);

const ALWAYS_BYPASS_LABELS = new Set<string>([
  "main-red",
  "upstream-changelog",
  "changelog",
  "human",
  "human-authored",
]);

/**
 * Determine whether a candidate issue always bypasses CONWIP backpressure
 * (human-authored issues, `main`-red bugs, changelogs, or configured bypass labels).
 */
export function isConwipBypassEligible(
  item: Pick<
    ConwipBypassItem,
    "labels" | "isHumanAuthored" | "isMainRed" | "isChangelog"
  >,
  configuredBypassLabels: readonly string[] = DEFAULT_CONWIP_BYPASS_LABELS,
): boolean {
  if (
    item.isHumanAuthored === true ||
    item.isMainRed === true ||
    item.isChangelog === true
  ) {
    return true;
  }
  const configured = new Set(
    configuredBypassLabels.map((l) => l.toLowerCase()),
  );
  for (const label of item.labels) {
    const lower = label.toLowerCase();
    if (ALWAYS_BYPASS_LABELS.has(lower) || configured.has(lower)) {
      return true;
    }
  }
  return false;
}

export interface EvaluateConwipParams {
  readonly readyCount: number;
  readonly lowWater?: number;
  readonly highWater?: number;
  readonly enabled?: boolean;
  readonly bypassLabels?: readonly string[];
  readonly pendingBypassCandidates?: readonly ConwipBypassItem[];
}

/**
 * Evaluate CONWIP queue band and pull-based replenishment target.
 * When `enabled === false` (Wave 3.0 T25 gate not yet activated), automated replenishment
 * stays disabled while human/main-red/changelog bypass items are still admitted.
 */
export function evaluateConwipReplenishment({
  readyCount,
  lowWater = DEFAULT_CONWIP_LOW_WATER,
  highWater = DEFAULT_CONWIP_HIGH_WATER,
  enabled = true,
  bypassLabels = DEFAULT_CONWIP_BYPASS_LABELS,
  pendingBypassCandidates = [],
}: EvaluateConwipParams): ConwipReplenishmentPlan {
  const safeReady = Math.max(0, Math.trunc(readyCount));
  const safeLow = Math.max(0, Math.trunc(lowWater));
  const safeHigh = Math.max(safeLow, Math.trunc(highWater));
  const state: "below-low" | "in-band" | "above-high" =
    safeReady < safeLow
      ? "below-low"
      : safeReady > safeHigh
        ? "above-high"
        : "in-band";

  const bypassAdmittedNumbers = Object.freeze(
    pendingBypassCandidates
      .filter((item) => isConwipBypassEligible(item, bypassLabels))
      .map((item) => item.number),
  );

  if (!enabled) {
    return Object.freeze({
      enabled: false,
      readyCount: safeReady,
      lowWater: safeLow,
      highWater: safeHigh,
      state,
      shouldReplenish: false,
      targetBatchSize: 0,
      gatedReason: "conwip-disabled-until-t25-gate",
      bypassAdmittedNumbers,
    });
  }

  const shouldReplenish = state === "below-low";
  const targetBatchSize = shouldReplenish
    ? Math.max(0, safeHigh - safeReady)
    : 0;

  return Object.freeze({
    enabled: true,
    readyCount: safeReady,
    lowWater: safeLow,
    highWater: safeHigh,
    state,
    shouldReplenish,
    targetBatchSize,
    gatedReason: null,
    bypassAdmittedNumbers,
  });
}
