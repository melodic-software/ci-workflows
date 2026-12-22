/**
 * Pure telemetry, run-result.v1.json, DORA+Rework metrics, and lifecycle-event.v1.jsonl types.
 * Zero Node builtins, zero I/O. Every exported interface declares readonly properties.
 */

import type {
  CapabilityTier,
  CostSource,
  EffortLevel,
  FailureClass,
  HarnessId,
  LifecycleEventType,
  ProviderId,
  RemediationKind,
  RoutingEnforcement,
  StopReason,
  WorkType,
} from "./domain-values.ts";
import type {
  AgentUsage,
  ChangeRef,
  DeepLink,
  DiscloseLimitsConfig,
  JudgeProvenance,
  RunRef,
  WorkItemRef,
} from "./types.ts";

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
  readonly status: "pass" | "fail" | "skip" | "hold" | "error" | "cancelled";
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

export type LifecycleEventStatus =
  | "queued"
  | "preparing"
  | "running"
  | "validating"
  | "completed"
  | "failed"
  | "handed-off"
  | "cancelled"
  | "waiting-human";

export interface LifecycleEvent {
  readonly schemaVersion: 1;
  readonly eventId: string;
  readonly eventType: LifecycleEventType;
  readonly timestamp: string;
  readonly traceparent: string;
  readonly repository: string;
  readonly stage: string;
  readonly status: LifecycleEventStatus;
  readonly workItemRef?: WorkItemRef | undefined;
  readonly changeRef?: ChangeRef | undefined;
  readonly runRef: RunRef;
  readonly humanActionRequired?: HumanActionRequired | undefined;
  readonly deepLinks: readonly DeepLink[];
  readonly dispatchMetadata: Readonly<Record<string, unknown>>;
}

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
  readonly status: "pass" | "fail" | "skip" | "hold" | "error" | "cancelled";
  readonly failureClass?: FailureClass | undefined;
  readonly credentialRef?: string | undefined;
  readonly runId: string;
  readonly model: string;
  readonly genAiSystem?: string | undefined;
  readonly turnsUsed: number;
  readonly maxTurns?: number | undefined;
  readonly durationMs: number;
  readonly costUsd?: number | undefined;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number | undefined;
  readonly cacheWriteTokens?: number | undefined;
  readonly reasoningTokens?: number | undefined;
  readonly entityKind?: string | undefined;
  readonly entityId?: string | undefined;
  readonly repository?: string | undefined;
  readonly harnessProblemsCount?: number | undefined;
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
      readonly resource: {
        readonly attributes: readonly OtlpKeyValue[];
      };
      readonly scopeSpans: readonly [
        {
          readonly scope: {
            readonly name: "automation-core";
            readonly version: string;
          };
          readonly spans: readonly [OtlpSpanEntry];
        },
      ];
    },
  ];
}
