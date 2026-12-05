export interface KpiRollup {
  readonly schemaVersion: 1;
  readonly generatedAt: string;
  readonly e2eLeadTime: {
    readonly count: number;
    readonly p50Ms: number | null;
    readonly p90Ms: number | null;
    readonly minMs: number | null;
    readonly maxMs: number | null;
  };
  readonly workflowSkipRepeat: {
    readonly totalRuns: number;
    readonly skippedRuns: number;
    readonly skipRate: number;
    readonly repeatRuns: number;
    readonly repeatRate: number;
  };
  readonly prCiHoldChurn: {
    readonly totalPrs: number;
    readonly ciHoldEvents: number;
    readonly rechecksAfterHold: number;
    readonly churnRate: number;
  };
  readonly mergeQueue: {
    readonly enqueuedCount: number;
    readonly evictedCount: number;
    readonly evictionRate: number;
    readonly residencyP50Ms: number | null;
    readonly residencyP90Ms: number | null;
  };
  readonly concurrencySaturation: {
    readonly samples: number;
    readonly maxActiveSlots: number;
    readonly maxConcurrent: number;
    readonly avgUtilization: number;
    readonly saturatedCount: number;
    readonly saturationRate: number;
  };
  readonly tokenUsage: {
    readonly totalInputTokens: number;
    readonly totalOutputTokens: number;
    readonly totalCacheReadTokens: number;
    readonly peakLegTokens: number;
    readonly peakRunTokens: number;
    readonly totalCostUsd: number;
  };
  readonly autonomousMerge: {
    readonly totalMerges: number;
    readonly autonomousMerges: number;
    readonly humanAssistedMerges: number;
    readonly autonomousMergeShare: number;
  };
  readonly postMergeRevert: {
    readonly totalMerges: number;
    readonly revertedMerges: number;
    readonly revertRate: number;
  };
  readonly perfBudget: {
    readonly checksCount: number;
    readonly budgetBreaches: number;
    readonly maxDurationMs: number | null;
    readonly p95DurationMs: number | null;
    readonly budgetMs: number;
  };
}

export declare function isValidTraceparent(header: unknown): boolean;
export declare function parseTraceparent(header: unknown): {
  readonly version: string;
  readonly traceId: string;
  readonly parentSpanId: string;
  readonly traceFlags: string;
  readonly sampled: boolean;
} | null;
export declare function buildTraceContext(input: {
  readonly runId: string | number;
  readonly runAttempt: string | number;
  readonly job: string;
  readonly lane: string;
  readonly credentialSecretName: string;
}): {
  readonly traceId: string;
  readonly spanId: string;
  readonly traceparent: string;
};
export declare function deriveTraceContext(input?: {
  readonly parentTraceparent?: string | null | undefined;
  readonly runId?: string | number | undefined;
  readonly runAttempt?: string | number | undefined;
  readonly job?: string | undefined;
  readonly lane?: string | undefined;
  readonly stage?: string | undefined;
  readonly entityKind?: string | undefined;
  readonly entityId?: string | number | undefined;
  readonly credentialSecretName?: string | undefined;
}): {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId: string | null;
  readonly traceparent: string;
};
export declare function buildFactorySpanAttributes(input: {
  readonly pipelineName: string;
  readonly taskName: string;
  readonly runId: string | number;
  readonly taskResult: "success" | "failure" | "skipped" | "cancelled";
  readonly stage?: string;
  readonly entityKind?: string;
  readonly entityId?: string | number;
  readonly providerSystem?: string;
  readonly model?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
}): Readonly<Record<string, string | number | boolean>>;
export declare function buildOtlpSpanRecord(span: {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string | null | undefined;
  readonly name: string;
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  readonly status: "ok" | "error";
  readonly attributes: Readonly<Record<string, string | number | boolean>>;
}): Record<string, unknown>;
export declare function buildLaneOutcomeEvent(input: {
  readonly lane: string;
  readonly stage: string;
  readonly outcome: "success" | "failure" | "timeout" | "skip" | "cancellation";
  readonly failureClass?: string | null;
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string | null;
  readonly runId?: number | string | null;
  readonly runAttempt?: number | string | null;
  readonly entityKind?: string | null;
  readonly entityId?: string | number | null;
  readonly durationMs?: number | null;
  readonly turns?: number | null;
  readonly maxTurns?: number | null;
  readonly models?: readonly string[];
  readonly inputTokens?: number | null;
  readonly outputTokens?: number | null;
  readonly cacheReadTokens?: number | null;
  readonly costUsd?: number | null;
  readonly recordedAt: string;
}): Record<string, unknown>;
export declare function computePercentile(
  values: readonly number[],
  p: number,
): number | null;
export declare function computeKpiRollup(
  events: readonly Record<string, unknown>[],
  options?: { readonly perfBudgetMs?: number; readonly generatedAt?: string },
): KpiRollup;
export declare function formatKpiRollupNdjson(rollup: KpiRollup): string;
export declare function renderKpiRollupMarkdown(rollup: KpiRollup): string;
export declare function appendJsonlRecord(
  filePath: string,
  record: unknown,
): void;
export declare function readJsonlRecords(
  filePath: string,
): Record<string, unknown>[];
export declare class OtlpEndpointError extends Error {
  constructor(message: string);
}
export declare function validateOtlpEndpoint(rawUrl: string): string;
export declare function exportOtlpPayload(
  payload: unknown,
  options?: {
    readonly endpoint?: string | undefined;
    readonly timeoutMs?: number;
    readonly fetchImpl?: typeof fetch;
  },
): Promise<{
  readonly exported: boolean;
  readonly skipped: boolean;
  readonly endpoint?: string;
  readonly status?: number;
  readonly reason?: string;
  readonly error?: string;
}>;
export declare function formatVerdictNdjson(observation: {
  readonly sequence: number;
  readonly observedAt: string;
  readonly verdict: import("../../shared/types.js").PrVerdict;
}): string;
export declare function renderFrontierOutput(params: {
  readonly stack: import("../../shared/types.js").StackFrontierVerdict;
  readonly observedAt: string;
  readonly pretty?: boolean;
  readonly startSequence?: number;
}): string;
export declare const PR_VERDICT_COMMENT_MARKER: string;
export declare const UNBLOCK_STICKY_COMMENT_MARKER: string;
export declare function formatSeverityBadge(severity: unknown): string;
export declare function renderPrVerdictComment(input: {
  readonly outcome: string;
  readonly headSha: string;
  readonly codeVerdict: string;
  readonly codeFindingsCount?: number;
  readonly securityVerdict: string;
  readonly securityFindingsCount?: number;
  readonly specStatus?: string;
  readonly verifyHold?: boolean;
  readonly coverageMode?: string;
  readonly shardCount?: number | string;
  readonly riskTier?: string;
  readonly riskScore?: number | string;
  readonly dependabotTier?: string;
  readonly failureReasons?: readonly string[];
  readonly holdReasons?: readonly string[];
  readonly findings?: readonly {
    readonly lane?: string;
    readonly severity?: string;
    readonly path?: string;
    readonly line?: number;
    readonly message?: string;
    readonly action?: string;
  }[];
}): string;
export declare function renderUnblockStickyComment(input: {
  readonly status: string;
  readonly round: number | string;
  readonly maxRounds: number | string;
  readonly summary: string;
  readonly verificationCommand?: string;
  readonly pushed?: boolean;
  readonly newHeadSha?: string;
  readonly pushOutcome?: string;
  readonly escalationReason?: string;
  readonly escalated?: boolean;
  readonly marker?: string;
  readonly previousBody?: string;
}): string;
export declare function renderStageStepSummary(
  report: import("../../shared/types.js").StageReport,
): string;
export declare function renderFrontierStepSummary(
  stack: import("../../shared/types.js").StackFrontierVerdict,
): string;
export declare function writeStepSummary(
  markdown: string,
  summaryPath?: string,
): boolean;
