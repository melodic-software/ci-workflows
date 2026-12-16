/**
 * Pure telemetry, OTLP span, run-result, canonical transcript, and lifecycle-event
 * TypeScript contracts. Zero Node builtins, zero I/O.
 */

import type {
  AgentRunStatus,
  CanonicalTranscriptKind,
  CapabilityTier,
  CostSource,
  EffortLevel,
  FailureClass,
  HarnessId,
  LifecycleEventStatus,
  LifecycleEventType,
  ProviderId,
  RemediationKind,
  RoutingEnforcement,
  StopReason,
  WorkType,
} from "./domain-values.ts";

export interface TraceContext {
  readonly traceId: string;
  readonly spanId: string;
  readonly traceFlags: string;
  readonly traceparent: string;
}

export interface AutomationSpanAttributeInput {
  readonly capability?: string | undefined;
  readonly stage: string;
  readonly harness: HarnessId;
  readonly provider: ProviderId | string;
  readonly workType: WorkType;
  readonly capabilityTier: CapabilityTier;
  readonly routingEnforcement: RoutingEnforcement;
  readonly stopReason: StopReason;
  readonly status: AgentRunStatus;
  readonly failureClass?: FailureClass | undefined;
  readonly credentialRef?: string | undefined;
  readonly runId: string;
  readonly model: string;
  readonly genAiSystem?: string | undefined;
  readonly turnsUsed: number;
  readonly durationMs: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number | undefined;
  readonly cacheWriteTokens?: number | undefined;
  readonly reasoningTokens?: number | undefined;
}

export type TelemetryPrimitive = string | number | boolean;
export type OtlpSpanAttributes = Readonly<Record<string, TelemetryPrimitive>>;

export interface OtlpKeyValue {
  readonly key: string;
  readonly value:
    | { readonly stringValue: string }
    | { readonly intValue: string }
    | { readonly doubleValue: number }
    | { readonly boolValue: boolean };
}

export interface OtlpSpanEntry {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string | undefined;
  readonly name: string;
  readonly kind: 0 | 1 | 2 | 3 | 4 | 5;
  readonly startTimeUnixNano: string;
  readonly endTimeUnixNano: string;
  readonly attributes: readonly OtlpKeyValue[];
  readonly status: {
    readonly code: 0 | 1 | 2;
    readonly message?: string | undefined;
  };
}

export interface OtlpSpanRecord {
  readonly resourceSpans: readonly [
    {
      readonly resource: { readonly attributes: readonly OtlpKeyValue[] };
      readonly scopeSpans: readonly [
        {
          readonly scope: { readonly name: string; readonly version: string };
          readonly spans: readonly [OtlpSpanEntry];
        },
      ];
    },
  ];
}

export interface WorkItemRef {
  readonly provider: string;
  readonly id: string;
  readonly url: string;
  readonly title?: string | undefined;
}

export interface ChangeRef {
  readonly provider: string;
  readonly id: string;
  readonly url: string;
  readonly headSha: string;
}

export interface RunRef {
  readonly id: string;
  readonly url: string;
  readonly runner: string;
  readonly attempt: number;
}

export interface DeepLink {
  readonly label: string;
  readonly url: string;
}

export interface JudgeProvenance {
  readonly catalogSha: string;
  readonly resolvedModelId: string;
  readonly rubricHash: string;
}

export interface DiscloseLimitsConfig {
  readonly maxTurns?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly notice?: string | undefined;
}

export interface AgentUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens: number;
  readonly contextWindowTokens: number | null;
}

export interface DeliveryMetrics {
  readonly firstCommitAt?: string | undefined;
  readonly workItemAdmittedAt?: string | undefined;
  readonly mergedAt?: string | undefined;
  readonly releasedAt?: string | undefined;
  readonly headSha?: string | undefined;
  readonly target?: string | undefined;
  readonly outcome?:
    | "success"
    | "failure"
    | "rolled-back"
    | "aborted"
    | undefined;
  readonly revertsSha?: string | undefined;
  readonly fixesSha?: string | undefined;
}

export interface RecoveryMetrics {
  readonly incidentDetectedAt?: string | undefined;
  readonly restoredAt?: string | undefined;
}

export interface ReworkMetrics {
  readonly revisionCount?: number | undefined;
  readonly unblockRounds?: number | undefined;
  readonly reverted?: boolean | undefined;
}

export interface AgentExecutionCost {
  readonly amountUsd: number | null;
  readonly source: CostSource;
}

export interface AgentExecutionRouting {
  readonly workType: WorkType;
  readonly capabilityTier: CapabilityTier;
  readonly effort?: EffortLevel | undefined;
  readonly enforcement: RoutingEnforcement;
  readonly catalogSha?: string | undefined;
}

export interface AgentExecutionArtifacts {
  readonly structuredOutputPath?: string | undefined;
  readonly transcriptPath?: string | undefined;
  readonly sealedTranscriptPath?: string | undefined;
  readonly otelPath?: string | undefined;
  readonly sealedOtelPath?: string | undefined;
  readonly patchPath?: string | undefined;
}

export interface AgentExecutionPartition {
  readonly index: number;
  readonly count: number;
  readonly id?: string | undefined;
}

export interface AgentExecutionResult {
  readonly schemaVersion: 1;
  readonly runId: string;
  readonly runAttempt?: number | undefined;
  readonly traceId?: string | undefined;
  readonly spanId?: string | undefined;
  readonly traceparent?: string | undefined;
  readonly capability?: string | undefined;
  readonly stage: string;
  readonly partition?: AgentExecutionPartition | undefined;
  readonly status: AgentRunStatus;
  readonly failureClass?: FailureClass | undefined;
  readonly harness: HarnessId;
  readonly provider: ProviderId | string;
  readonly model: string;
  readonly modelsUsed?: readonly string[] | undefined;
  readonly routing: AgentExecutionRouting;
  readonly stopReason: StopReason;
  readonly usage: AgentUsage;
  readonly cost: AgentExecutionCost;
  readonly durationMs: number;
  readonly turnsUsed: number;
  readonly maxTurns?: number | undefined;
  readonly resetsAt?: string | null | undefined;
  readonly handoff?: boolean | undefined;
  readonly handoffReason?: "credit-stop" | "limit-stop" | "auth" | undefined;
  readonly harnessProblems?: readonly string[] | undefined;
  readonly discloseLimits?: DiscloseLimitsConfig | undefined;
  readonly remediationKind?: RemediationKind | undefined;
  readonly judgeProvenance?: JudgeProvenance | undefined;
  readonly workItemRef?: WorkItemRef | undefined;
  readonly changeRef?: ChangeRef | undefined;
  readonly delivery?: DeliveryMetrics | undefined;
  readonly recovery?: RecoveryMetrics | undefined;
  readonly rework?: ReworkMetrics | undefined;
  readonly artifacts?: AgentExecutionArtifacts | undefined;
  readonly recordedAt: string;
}

export interface HumanActionRequired {
  readonly tier: 2 | 3;
  readonly kind: string;
  readonly summary: string;
  readonly options?: readonly string[] | undefined;
  readonly deepLinks: readonly DeepLink[];
}

export interface LifecycleEvent {
  readonly schemaVersion: 1;
  readonly eventId: string;
  readonly eventType: LifecycleEventType;
  readonly timestamp: string;
  readonly traceparent: string;
  readonly repository: string;
  readonly stage: string;
  readonly status: LifecycleEventStatus;
  readonly workItemRef: WorkItemRef;
  readonly changeRef?: ChangeRef | undefined;
  readonly runRef: RunRef;
  readonly humanActionRequired?: HumanActionRequired | undefined;
  readonly deepLinks: readonly DeepLink[];
  readonly dispatchMetadata: Readonly<Record<string, unknown>>;
}

export interface CanonicalTranscriptUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens: number;
}

export interface CanonicalTranscriptEvent {
  readonly schemaVersion: 1;
  readonly sequence: number;
  readonly timestamp: string;
  readonly kind: CanonicalTranscriptKind;
  readonly harness: HarnessId;
  readonly role?: "system" | "user" | "assistant" | "tool" | undefined;
  readonly turn?: number | undefined;
  readonly messageId?: string | undefined;
  readonly parentToolUseId?: string | null | undefined;
  readonly model?: string | undefined;
  readonly toolName?: string | undefined;
  readonly toolUseId?: string | undefined;
  readonly text?: string | undefined;
  readonly isError?: boolean | undefined;
  readonly error?:
    | {
        readonly code?: string | undefined;
        readonly status?: number | undefined;
        readonly message?: string | undefined;
      }
    | undefined;
  readonly stopReason?: StopReason | undefined;
  readonly usage?: CanonicalTranscriptUsage | undefined;
  readonly costUsd?: number | null | undefined;
  readonly durationMs?: number | null | undefined;
  readonly rateLimit?:
    | {
        readonly window: string;
        readonly utilization?: number | null | undefined;
        readonly resetsAt?: string | null | undefined;
        readonly status: string;
      }
    | undefined;
}
