import type {
  AgentExecutionResult,
  AgentInvocation,
  AgentOutcome,
  AllowedEffect,
  ChangeRef,
  DeliveryMetrics,
  HarnessId,
  JudgeProvenance,
  ModelLevel,
  RecoveryMetrics,
  ReworkMetrics,
  RoutingEnforcement,
  WorkItemRef,
  WorkType,
} from "#shared/kernel/index.ts";
import type { OtlpSpanRecord, TraceContext } from "#shared/telemetry/index.ts";

import type { ClassifiedExecutionFailure } from "../failure-classifier.ts";
import type { HarnessDriver, PreparedHarnessInvocation } from "../harnesses/types.ts";
import type { GitOptions } from "../isolated-git.ts";
import type { ParsedStreamResult } from "../stream-parser.ts";
import type { TransportRequest, TransportResponse } from "../transport.ts";

export type SchemaValidateFn = (
  schema: Readonly<Record<string, unknown>>,
  data: unknown,
) =>
  | Promise<{ readonly valid: boolean; readonly errors: readonly string[] }>
  | { readonly valid: boolean; readonly errors: readonly string[] };

export interface ExecutionRoutingInput {
  readonly workType: WorkType;
  readonly capabilityTier: ModelLevel;
  readonly effort?: "low" | "medium" | "high" | "xhigh" | "max" | undefined;
  readonly enforcement: RoutingEnforcement;
  readonly catalogSha?: string | undefined;
}

export interface ExecutionContext {
  readonly runId: string;
  readonly runAttempt: number;
  readonly capability?: string | undefined;
  readonly stage: string;
  readonly provider: string;
  readonly harness: HarnessId;
  readonly driver?: HarnessDriver | undefined;
  readonly routing: ExecutionRoutingInput;
  readonly allowedEffects: readonly AllowedEffect[];
  readonly invocation: AgentInvocation;
  readonly prepared: PreparedHarnessInvocation;
  readonly outputDir: string;
  readonly jsonSchema?: Readonly<Record<string, unknown>> | undefined;
  readonly mcpSecrets?: Readonly<Record<string, string>> | undefined;
  readonly sealPublicKey?: string | undefined;
  readonly otlpEndpoint?: string | undefined;
  readonly allowInsecureLocalHttp?: boolean | undefined;
  readonly workItemRef?: WorkItemRef | undefined;
  readonly changeRef?: ChangeRef | undefined;
  readonly judgeProvenance?: JudgeProvenance | undefined;
  readonly delivery?: DeliveryMetrics | undefined;
  readonly recovery?: RecoveryMetrics | undefined;
  readonly rework?: ReworkMetrics | undefined;
  readonly validateSchema?: SchemaValidateFn | undefined;
  readonly exportPatchOnSuccess?: boolean | undefined;
  readonly liveLog?: boolean | undefined;
  readonly liveLogWriter?: ((text: string) => void) | undefined;
  readonly writeLogFile?: boolean | undefined;
  readonly writeTranscriptJson?: boolean | undefined;
  readonly gitExecutor?:
    | ((
        args: readonly string[],
        cwd: string,
        options?: GitOptions,
      ) => Promise<{ readonly exitCode: number; readonly stdout: string }>)
    | undefined;

  traceContext?: TraceContext | undefined;
  startTimeUnixNano?: bigint | undefined;
  endTimeUnixNano?: bigint | undefined;
  durationMs?: number | undefined;
  secretsToScrub: readonly string[];
  transportRequest: TransportRequest;
  transportResponse?: TransportResponse | undefined;
  parsedStream?: ParsedStreamResult | undefined;
  validatedStructuredOutput?: unknown;
  schemaValidationError?: string | undefined;
  webAccessProblem?: string | undefined;
  subagentLimitProblem?: string | undefined;
  patchPath?: string | undefined;
  policyViolations: string[];
  classifiedFailure?: ClassifiedExecutionFailure | undefined;
  runResult?: AgentExecutionResult | undefined;
  outcome?: AgentOutcome | undefined;
  otelPayload?: OtlpSpanRecord | undefined;
  readonly extraProblems: string[];
  liveLogLines?: readonly string[] | undefined;
}

export type MiddlewareNext = () => Promise<void>;

export type ExecutionMiddleware = (ctx: ExecutionContext, next: MiddlewareNext) => Promise<void>;
