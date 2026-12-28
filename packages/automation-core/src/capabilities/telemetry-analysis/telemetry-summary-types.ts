import type { RemediationKind } from "#shared/kernel/index.ts";

import type {
  KpiRunSample,
  SemanticClassifierCalibrationOptions,
  SemanticClassifierCalibrationSummary,
} from "./kpi-metrics.ts";

export interface TelemetrySampleExtended extends KpiRunSample {
  readonly failureClass?: string | undefined;
  readonly stopReason?: string | undefined;
  readonly handoffReason?: string | undefined;
  readonly fallbackReason?: string | undefined;
  readonly timestampIso?: string | undefined;
  readonly harnessProblems?: readonly string[] | undefined;
  readonly harnessProblemsCount?: number | undefined;
}

export interface TelemetryHarnessProblemGroup {
  readonly fingerprint: string;
  readonly stageId: string;
  readonly summary: string;
  readonly count: number;
}

export interface TelemetryHarnessProblemsSummary {
  readonly totalCount: number;
  readonly affectedRuns: number;
  readonly byStage: Readonly<Record<string, number>>;
  readonly topProblems: readonly TelemetryHarnessProblemGroup[];
}

export interface TelemetryStageKpi {
  readonly stageId: string;
  readonly runsTotal: number;
  readonly passCount: number;
  readonly failCount: number;
  readonly skipCount: number;
  readonly holdCount: number;
  readonly failureRate: number;
  readonly p95DurationMs: number;
  readonly totalCostUsd: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly totalCacheReadTokens: number;
  readonly quotaStops: number;
  readonly authStops: number;
  readonly maxTurnsStops: number;
  readonly timeoutStops: number;
  readonly harnessProblemsCount?: number | undefined;
}

export interface TelemetryRemediationRecommendation {
  readonly id: string;
  readonly stageId: string;
  readonly remediationKind: RemediationKind;
  readonly severity: "critical" | "high" | "medium" | "low";
  readonly triggerMetric: string;
  readonly observedValue: number;
  readonly thresholdValue: number;
  readonly summary: string;
}

export interface TelemetrySummaryWindow {
  readonly startIso: string;
  readonly endIso: string;
  readonly lookbackDays: number;
  readonly runsAnalyzed: number;
}

export interface TelemetrySummaryTotals {
  readonly runsTotal: number;
  readonly passCount: number;
  readonly failCount: number;
  readonly skipCount: number;
  readonly holdCount: number;
  readonly p95DurationMs: number;
  readonly totalCostUsd: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly totalCacheReadTokens: number;
  readonly cacheHitRatio: number;
  readonly quotaEventsTotal: number;
  readonly rateLimitStopsTotal: number;
}

export interface TelemetrySummaryDora {
  readonly mergedDeployments: number;
  readonly deploymentFrequencyPerDay: number;
  readonly leadTimeMedianMs: number;
  readonly mttrMedianMs: number;
}

export interface TelemetrySummaryRework {
  readonly reworkRate: number;
  readonly unblockAttemptsTotal: number;
  readonly fixupCommitsTotal: number;
}

export interface TelemetrySummaryV1 {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly repository: string;
  readonly traceparent?: string | undefined;
  readonly window: TelemetrySummaryWindow;
  readonly totals: TelemetrySummaryTotals;
  readonly dora: TelemetrySummaryDora;
  readonly rework: TelemetrySummaryRework;
  readonly semanticClassifierCalibration?: SemanticClassifierCalibrationSummary | undefined;
  readonly harnessProblems?: TelemetryHarnessProblemsSummary | undefined;
  readonly stages: readonly TelemetryStageKpi[];
  readonly remediations: readonly TelemetryRemediationRecommendation[];
}

export interface BuildTelemetrySummaryInput {
  readonly samples: readonly TelemetrySampleExtended[];
  readonly repository: string;
  readonly generatedAt: string;
  readonly windowStartIso: string;
  readonly windowEndIso: string;
  readonly lookbackDays: number;
  readonly traceparent?: string | undefined;
  readonly calibrationOptions?: SemanticClassifierCalibrationOptions | undefined;
}
