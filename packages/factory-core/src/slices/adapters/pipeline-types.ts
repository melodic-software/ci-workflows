/**
 * Shared TypeScript contracts for the GoF `AgentMiddleware` pipeline.
 * Kept in a leaf module so middleware implementations and `pipeline.ts` form a strict DAG.
 */

import type {
  AgentAdapter,
  AgentInvocation,
  AgentOutcome,
  AgentProviderId,
  AgentUsage,
  FailureClass,
  ProcessRunner,
  Result,
  SandboxPolicy,
} from "../../shared/types.ts";
import type { parseAgentStream } from "./stream-parser.mjs";

export interface AgentCommandSpec {
  readonly command: string;
  readonly args: readonly string[];
}

export interface AgentSandboxCommand extends AgentCommandSpec {
  readonly readOnlyMounts: readonly string[];
}

export interface AgentRawExecution {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut?: boolean;
}

export interface AgentTraceState {
  readonly traceparent: string;
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId: string | null;
  readonly startTimeMs: number;
  endTimeMs?: number;
  durationMs?: number;
}

export interface AgentTelemetryRecord {
  readonly providerId: AgentProviderId;
  readonly providerSystem: string;
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId: string | null;
  readonly traceparent: string;
  readonly startTimeMs: number;
  readonly endTimeMs: number;
  readonly durationMs: number;
  readonly outcome: "success" | "failure";
  readonly failureClass: FailureClass | null;
  readonly handoffReason?: "credit-stop" | "limit-stop" | "auth";
  readonly model: string;
  readonly turnsUsed: number;
  readonly usage: AgentUsage;
  readonly spanRecord: Record<string, unknown>;
  readonly laneOutcomeEvent: Record<string, unknown>;
}

export interface AgentPipelineContext {
  readonly providerId: AgentProviderId;
  readonly request: AgentInvocation;
  secretValues: readonly string[];
  trace: AgentTraceState;
  readonly envOverrides: Record<string, string>;
  commandSpec?: AgentCommandSpec;
  sandboxCommand?: AgentSandboxCommand;
  rawExecution?: AgentRawExecution;
  parsedStream?: ReturnType<typeof parseAgentStream>;
  telemetry?: AgentTelemetryRecord;
  readonly metadata: Record<string, unknown>;
}

export type AgentNext = (
  ctx: AgentPipelineContext,
) => Promise<Result<AgentOutcome>>;

export type PrepareSandboxNext = (
  policy: SandboxPolicy,
) => Promise<Result<void>>;

export interface AgentMiddleware {
  (ctx: AgentPipelineContext, next: AgentNext): Promise<Result<AgentOutcome>>;
  prepareSandbox?: (
    policy: SandboxPolicy,
    next?: PrepareSandboxNext,
  ) => Promise<Result<void>>;
}

export interface TerminalAgentAdapter extends AgentAdapter {
  invokeWithContext?: (
    ctx: AgentPipelineContext,
  ) => Promise<Result<AgentOutcome>>;
}

export interface AgentEnvironmentSetup {
  readonly env: Readonly<Record<string, string>>;
  readonly cleanup?: () => void;
}

export interface StandardAdapterDefinition {
  readonly providerId: AgentProviderId;
  readonly providerLabel: string;
  readonly defaultBinary: string;
  readonly outDirPrefix: string;
  readonly requireExternalSandbox: boolean;
  readonly egressDescription?: string;
  readonly fixedArgs?: readonly string[];
  readonly buildArgs: (request: AgentInvocation) => readonly string[];
  readonly prepareEnvironment: (
    request: AgentInvocation,
    traceparent: string,
  ) => AgentEnvironmentSetup;
}

export interface StandardAdapterOptions {
  readonly binary?: string;
  readonly runProcess?: ProcessRunner;
  readonly hasBwrap?: () => boolean;
  readonly timeoutMs?: number;
  readonly onTelemetry?: (record: AgentTelemetryRecord) => void;
  readonly otelOutputFile?: string;
  readonly middlewares?: readonly AgentMiddleware[];
  readonly now?: () => number;
}
