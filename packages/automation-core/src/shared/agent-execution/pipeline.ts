/**
 * Zone 3 8-step agent execution pipeline composing:
 * withTranscriptSealing -> withOtelTelemetry -> withCanonicalOutcomeWriter -> withTraceContext ->
 * withWorkspacePatchValidator -> withStructuredOutputValidator -> withExternalSandbox -> withSecretScrub
 * wrapping clean `ExecutionTransport`.
 */

import fs from "node:fs";
import type {
  AgentExecutionResult,
  AgentInvocation,
  AgentOutcome,
  AllowedEffect,
  ChangeRef,
  DeliveryMetrics,
  JudgeProvenance,
  McpServerConfig,
  ProcessExecutor,
  RecoveryMetrics,
  ReworkMetrics,
  WorkItemRef,
} from "#shared/kernel/index.ts";
import { DEFAULT_COMMAND_TIMEOUT_MS } from "./constants.ts";
import { getHarnessDriver } from "./harnesses/registry.ts";
import type { PreparedHarnessInvocation } from "./harnesses/types.ts";
import { withCanonicalOutcomeWriter } from "./middleware/canonical-outcome-writer.ts";
import { withExternalSandbox } from "./middleware/external-sandbox.ts";
import { withOtelTelemetry } from "./middleware/otel-telemetry.ts";
import { withSecretScrub } from "./middleware/secret-scrub.ts";
import { withStructuredOutputValidator } from "./middleware/structured-output-validator.ts";
import { withTraceContext } from "./middleware/trace-context.ts";
import { withTranscriptSealing } from "./middleware/transcript-sealing.ts";
import type {
  ExecutionContext,
  ExecutionMiddleware,
  ExecutionRoutingInput,
  SchemaValidateFn,
} from "./middleware/types.ts";
import { withWorkspacePatchValidator } from "./middleware/workspace-patch-validator.ts";
import { getProviderMetadata } from "./provider-catalog.ts";
import {
  createHttpTransport,
  createProcessTransport,
  type ExecutionTransport,
  type HttpFetchLike,
} from "./transport.ts";

export interface RunAgentPipelineInput {
  readonly runId: string;
  readonly runAttempt?: number | undefined;
  readonly capability?: string | undefined;
  readonly stage: string;
  readonly harness?: AgentInvocation["stage"] | string | undefined;
  readonly provider?: string | undefined;
  readonly routing: ExecutionRoutingInput;
  readonly invocation: AgentInvocation;
  readonly outputDir: string;
  readonly promptText?: string | undefined;
  readonly jsonSchema?: Readonly<Record<string, unknown>> | undefined;
  readonly allowedEffects?: readonly AllowedEffect[] | undefined;
  readonly mcpServers?: readonly McpServerConfig[] | undefined;
  readonly mcpSecrets?: Readonly<Record<string, string>> | undefined;
  readonly endpointUrl?: string | undefined;
  readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly tempRootDir?: string | undefined;
  readonly allowInsecureLocalHttp?: boolean | undefined;
  readonly sealPublicKey?: string | undefined;
  readonly otlpEndpoint?: string | undefined;
  readonly bwrapBinary?: string | undefined;
  readonly workItemRef?: WorkItemRef | undefined;
  readonly changeRef?: ChangeRef | undefined;
  readonly judgeProvenance?: JudgeProvenance | undefined;
  readonly delivery?: DeliveryMetrics | undefined;
  readonly recovery?: RecoveryMetrics | undefined;
  readonly rework?: ReworkMetrics | undefined;
  readonly processExecutor?: ProcessExecutor | undefined;
  readonly fetchFn?: HttpFetchLike | undefined;
  readonly transport?: ExecutionTransport | undefined;
  readonly validateSchema?: SchemaValidateFn | undefined;
  readonly exportPatchOnSuccess?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly gitExecutor?: ExecutionContext["gitExecutor"];
  readonly preserveIsolatedHome?: boolean | undefined;
  readonly middlewares?: readonly ExecutionMiddleware[] | undefined;
}

export interface PipelineExecutionReport {
  readonly outcome: AgentOutcome;
  readonly runResult: AgentExecutionResult;
  readonly isolatedHomeDir: string;
  readonly prepared: PreparedHarnessInvocation;
}

export const DEFAULT_EXECUTION_MIDDLEWARES: readonly ExecutionMiddleware[] =
  Object.freeze([
    withTranscriptSealing,
    withOtelTelemetry,
    withCanonicalOutcomeWriter,
    withTraceContext,
    withWorkspacePatchValidator,
    withStructuredOutputValidator,
    withExternalSandbox,
    withSecretScrub,
  ]);

function loadJsonSchema(
  input: RunAgentPipelineInput,
): Readonly<Record<string, unknown>> | undefined {
  if (input.jsonSchema !== undefined) {
    return input.jsonSchema;
  }
  const schemaPath = input.invocation.jsonSchemaPath;
  if (
    schemaPath === undefined ||
    schemaPath.trim() === "" ||
    !fs.existsSync(schemaPath)
  ) {
    return undefined;
  }
  return JSON.parse(fs.readFileSync(schemaPath, "utf8")) as Readonly<
    Record<string, unknown>
  >;
}

function loadPromptText(input: RunAgentPipelineInput): string {
  if (input.promptText !== undefined) {
    return input.promptText;
  }
  if (
    input.invocation.promptPath.trim() !== "" &&
    fs.existsSync(input.invocation.promptPath)
  ) {
    return fs.readFileSync(input.invocation.promptPath, "utf8");
  }
  return "";
}

function composeMiddlewares(
  middlewares: readonly ExecutionMiddleware[],
  terminal: (ctx: ExecutionContext) => Promise<void>,
): (ctx: ExecutionContext) => Promise<void> {
  return async (ctx: ExecutionContext): Promise<void> => {
    let index = -1;
    async function dispatch(step: number): Promise<void> {
      if (step <= index) {
        throw new Error("Middleware called next() multiple times");
      }
      index = step;
      if (step === middlewares.length) {
        await terminal(ctx);
        return;
      }
      const mw = middlewares[step];
      if (mw === undefined) {
        await terminal(ctx);
        return;
      }
      await mw(ctx, () => dispatch(step + 1));
    }
    await dispatch(0);
  };
}

/** Creates an isolated, Zone 2 + Zone 3 8-middleware agent execution pipeline runner. */
export function createExecutionPipeline(defaults?: {
  readonly processExecutor?: ProcessExecutor | undefined;
  readonly fetchFn?: HttpFetchLike | undefined;
  readonly transport?: ExecutionTransport | undefined;
  readonly validateSchema?: SchemaValidateFn | undefined;
  readonly middlewares?: readonly ExecutionMiddleware[] | undefined;
}): {
  run(input: RunAgentPipelineInput): Promise<PipelineExecutionReport>;
} {
  return {
    async run(input: RunAgentPipelineInput): Promise<PipelineExecutionReport> {
      const driver = getHarnessDriver(
        input.harness ?? input.provider ?? "claude-code",
      );
      const provider = input.provider ?? getProviderMetadata(driver.id).id;
      const promptText = loadPromptText(input);
      const jsonSchema = loadJsonSchema(input);

      const effectiveTimeoutMs = input.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
      const startedAtMs = Date.now();

      const prepared = driver.prepareInvocation({
        invocation: {
          ...input.invocation,
          stage: input.invocation.stage ?? input.stage,
        },
        promptText,
        jsonSchema,
        mcpServers: input.mcpServers,
        mcpSecrets: input.mcpSecrets,
        allowedEffects: input.allowedEffects,
        endpointUrl: input.endpointUrl,
        baseEnv: input.baseEnv,
        tempRootDir: input.tempRootDir,
        allowInsecureLocalHttp: input.allowInsecureLocalHttp,
        timeoutMs: effectiveTimeoutMs,
        startedAtMs,
      });

      const transport =
        input.transport ??
        defaults?.transport ??
        (prepared.transportKind === "http"
          ? createHttpTransport(input.fetchFn ?? defaults?.fetchFn)
          : createProcessTransport(
              input.processExecutor ?? defaults?.processExecutor,
            ));

      const ctx: ExecutionContext = {
        runId: input.runId,
        runAttempt: input.runAttempt ?? 1,
        capability: input.capability,
        stage: input.stage,
        provider,
        harness: driver.id,
        routing: input.routing,
        allowedEffects: input.allowedEffects ?? ["read-only"],
        invocation: input.invocation,
        prepared,
        outputDir: input.outputDir,
        jsonSchema,
        mcpSecrets: input.mcpSecrets,
        sealPublicKey: input.sealPublicKey,
        otlpEndpoint: input.otlpEndpoint,
        allowInsecureLocalHttp: input.allowInsecureLocalHttp,
        bwrapBinary: input.bwrapBinary,
        workItemRef: input.workItemRef,
        changeRef: input.changeRef,
        judgeProvenance: input.judgeProvenance,
        delivery: input.delivery,
        recovery: input.recovery,
        rework: input.rework,
        validateSchema: input.validateSchema ?? defaults?.validateSchema,
        exportPatchOnSuccess: input.exportPatchOnSuccess,
        gitExecutor: input.gitExecutor,
        secretsToScrub: Object.freeze([]),
        transportRequest: Object.freeze({
          kind: prepared.transportKind,
          command: prepared.command,
          args: prepared.args,
          cwd: prepared.cwd,
          env: prepared.env,
          stdinText: prepared.stdinText,
          endpointUrl: prepared.endpointUrl,
          headers: prepared.headers,
          allowInsecureLocalHttp: prepared.allowInsecureLocalHttp,
          timeoutMs: effectiveTimeoutMs,
        }),
        workspaceViolations: [],
        extraProblems: [],
      };

      const chain = composeMiddlewares(
        input.middlewares ??
          defaults?.middlewares ??
          DEFAULT_EXECUTION_MIDDLEWARES,
        async (execCtx) => {
          execCtx.transportResponse = await transport.execute(
            execCtx.transportRequest,
          );
        },
      );

      try {
        await chain(ctx);
      } finally {
        if (input.preserveIsolatedHome !== true) {
          prepared.cleanup();
        }
      }

      if (ctx.outcome === undefined || ctx.runResult === undefined) {
        throw new Error(
          "Execution pipeline completed without outcome/runResult",
        );
      }

      return Object.freeze({
        outcome: ctx.outcome,
        runResult: ctx.runResult,
        isolatedHomeDir: prepared.isolatedHomeDir,
        prepared,
      });
    },
  };
}

/** Alias preserving `#7` compatibility for `run-automation-core` callers. */
export const createAgentPipeline = createExecutionPipeline;
