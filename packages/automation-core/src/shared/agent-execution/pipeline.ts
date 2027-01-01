import fs from "node:fs";

import {
  type AgentExecutionResult,
  type AgentInvocation,
  type AgentOutcome,
  type AllowedEffect,
  type ChangeRef,
  type DeliveryMetrics,
  type JudgeProvenance,
  type McpServerConfig,
  type ProcessExecutor,
  type RecoveryMetrics,
  type ReworkMetrics,
  SecurityGuardError,
  type WorkItemRef,
} from "#shared/kernel/index.ts";
import { readOutputSchema } from "#shared/runtime/index.ts";

import { DEFAULT_COMMAND_TIMEOUT_MS } from "./constants.ts";
import { DEFAULT_HARNESS_REGISTRY, type HarnessRegistry } from "./harnesses/registry.ts";
import type { HarnessDriver, PreparedHarnessInvocation } from "./harnesses/types.ts";
import { withCanonicalOutcomeWriter } from "./middleware/canonical-outcome-writer.ts";
import { withOtelTelemetry } from "./middleware/otel-telemetry.ts";
import { withResultLine } from "./middleware/result-line.ts";
import { withSecretScrub } from "./middleware/secret-scrub.ts";
import { withStructuredOutputValidator } from "./middleware/structured-output-validator.ts";
import { withSubagents } from "./middleware/subagents.ts";
import { withTraceContext } from "./middleware/trace-context.ts";
import { withTranscriptSealing } from "./middleware/transcript-sealing.ts";
import type {
  ExecutionContext,
  ExecutionMiddleware,
  ExecutionRoutingInput,
  SchemaValidateFn,
} from "./middleware/types.ts";
import { withWebAccessCheck } from "./middleware/web-access-check.ts";
import { withWorkspacePatchValidator } from "./middleware/workspace-patch-validator.ts";
import { describeMissingCheckTools } from "./missing-check-tools.ts";
import { getProviderMetadata } from "./provider-catalog.ts";
import {
  assertBwrapRoBindAvailable,
  type IsolationProbeOverrides,
  verifyDriverHostIsolation,
  withFileCommandLock,
  wrapCommandWithBwrapRoBind,
} from "./runtime-isolation.ts";
import { prependStandingInstructions } from "./standing-instructions.ts";
import { assertAllowedEffectsMatched } from "./tool-permissions.ts";
import { createProcessTransport, type ExecutionTransport } from "./transport.ts";

export type { IsolationProbeOverrides };

export interface RunAgentPipelineInput {
  readonly runId: string;
  readonly runAttempt?: number | undefined;
  readonly capability?: string | undefined;
  readonly stage: string;
  readonly harness?: string | undefined;
  readonly provider?: string | undefined;
  readonly routing: ExecutionRoutingInput;
  readonly invocation: AgentInvocation;
  readonly outputDir: string;
  readonly promptText?: string | undefined;
  readonly standingInstructionsPath?: string | undefined;
  readonly jsonSchema?: Readonly<Record<string, unknown>> | undefined;
  readonly allowedEffects?: readonly AllowedEffect[] | undefined;
  readonly mcpServers?: readonly McpServerConfig[] | undefined;
  readonly mcpSecrets?: Readonly<Record<string, string>> | undefined;
  readonly baseEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly tempRootDir?: string | undefined;
  readonly allowInsecureLocalHttp?: boolean | undefined;
  readonly sealPublicKey?: string | undefined;
  readonly otlpEndpoint?: string | undefined;
  readonly workItemRef?: WorkItemRef | undefined;
  readonly changeRef?: ChangeRef | undefined;
  readonly judgeProvenance?: JudgeProvenance | undefined;
  readonly delivery?: DeliveryMetrics | undefined;
  readonly recovery?: RecoveryMetrics | undefined;
  readonly rework?: ReworkMetrics | undefined;
  readonly processExecutor?: ProcessExecutor | undefined;
  readonly transport?: ExecutionTransport | undefined;
  readonly harnessRegistry?: HarnessRegistry | undefined;
  readonly driver?: HarnessDriver | undefined;
  readonly validateSchema?: SchemaValidateFn | undefined;
  readonly exportPatchOnSuccess?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxOutputBytes?: number | undefined;
  readonly liveLog?: boolean | undefined;
  readonly liveLogWriter?: ((text: string) => void) | undefined;
  readonly writeLogFile?: boolean | undefined;
  readonly writeTranscriptJson?: boolean | undefined;
  readonly verifyIsolation?: boolean | undefined;
  readonly lockFileCommands?: boolean | undefined;
  readonly managedSettingsPath?: string | undefined;
  readonly cliDir?: string | undefined;
  readonly isolationLockDirs?: readonly string[] | undefined;
  readonly isolationProbes?: IsolationProbeOverrides | undefined;
  readonly gitExecutor?: ExecutionContext["gitExecutor"];
  readonly preserveIsolatedHome?: boolean | undefined;
  readonly enableProblemReportingMcp?: boolean | undefined;
  readonly middlewares?: readonly ExecutionMiddleware[] | undefined;
}

export interface PipelineExecutionReport {
  readonly outcome: AgentOutcome;
  readonly runResult: AgentExecutionResult;
  readonly isolatedHomeDir: string;
  readonly prepared: PreparedHarnessInvocation;
  readonly apiErrorStatus?: number | undefined;
  readonly limitRejected?: boolean | undefined;
}

export const DEFAULT_EXECUTION_MIDDLEWARES: readonly ExecutionMiddleware[] = Object.freeze([
  withTranscriptSealing,
  withOtelTelemetry,
  withCanonicalOutcomeWriter,
  withTraceContext,
  withWorkspacePatchValidator,
  withWebAccessCheck,
  withStructuredOutputValidator,
  withSecretScrub,
  withSubagents,
  withResultLine,
]);

function loadJsonSchema(
  input: RunAgentPipelineInput,
): Readonly<Record<string, unknown>> | undefined {
  if (input.jsonSchema !== undefined) {
    return input.jsonSchema;
  }
  const schemaPath = input.invocation.jsonSchemaPath;
  if (schemaPath === undefined || schemaPath.trim() === "" || !fs.existsSync(schemaPath)) {
    return undefined;
  }
  return readOutputSchema(schemaPath);
}

function loadPromptText(input: RunAgentPipelineInput): string {
  if (input.promptText !== undefined) {
    return input.promptText;
  }
  if (input.invocation.promptPath.trim() !== "" && fs.existsSync(input.invocation.promptPath)) {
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

interface ExecutionPipelineDefaults {
  readonly processExecutor?: ProcessExecutor | undefined;
  readonly transport?: ExecutionTransport | undefined;
  readonly harnessRegistry?: HarnessRegistry | undefined;
  readonly validateSchema?: SchemaValidateFn | undefined;
  readonly middlewares?: readonly ExecutionMiddleware[] | undefined;
}

function resolvePipelineDriverAndProvider(
  input: RunAgentPipelineInput,
  defaults?: ExecutionPipelineDefaults,
): { readonly driver: HarnessDriver; readonly provider: string } {
  const registry = input.harnessRegistry ?? defaults?.harnessRegistry ?? DEFAULT_HARNESS_REGISTRY;
  const driver =
    input.driver ??
    registry.getDriver(input.harness ?? input.provider ?? registry.defaultHarnessId);
  const driverProvider = getProviderMetadata(driver.id).id;
  if (input.provider !== undefined) {
    const requestedProvider = getProviderMetadata(input.provider).id;
    if (requestedProvider !== driverProvider) {
      throw new SecurityGuardError(
        "PROVIDER_HARNESS_MISMATCH",
        `provider "${input.provider}" (${requestedProvider}) does not match harness "${driver.id}" (${driverProvider})`,
      );
    }
  }
  return { driver, provider: driverProvider };
}

function resolvePipelineTransport(
  input: RunAgentPipelineInput,
  defaults?: ExecutionPipelineDefaults,
): ExecutionTransport {
  return (
    input.transport ??
    defaults?.transport ??
    createProcessTransport(input.processExecutor ?? defaults?.processExecutor)
  );
}

function buildExecutionContext(params: {
  readonly input: RunAgentPipelineInput;
  readonly defaults?: ExecutionPipelineDefaults | undefined;
  readonly driver: HarnessDriver;
  readonly provider: string;
  readonly prepared: PreparedHarnessInvocation;
  readonly jsonSchema: Readonly<Record<string, unknown>> | undefined;
  readonly effectiveTimeoutMs: number;
}): ExecutionContext {
  const { input, defaults, driver, provider, prepared, jsonSchema, effectiveTimeoutMs } = params;
  return {
    runId: input.runId,
    runAttempt: input.runAttempt ?? 1,
    capability: input.capability,
    stage: input.stage,
    provider,
    harness: driver.id,
    driver,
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
    workItemRef: input.workItemRef,
    changeRef: input.changeRef,
    judgeProvenance: input.judgeProvenance,
    delivery: input.delivery,
    recovery: input.recovery,
    rework: input.rework,
    validateSchema: input.validateSchema ?? defaults?.validateSchema,
    exportPatchOnSuccess: input.exportPatchOnSuccess,
    liveLog: input.liveLog,
    liveLogWriter: input.liveLogWriter,
    writeLogFile: input.writeLogFile,
    writeTranscriptJson: input.writeTranscriptJson,
    gitExecutor: input.gitExecutor,
    secretsToScrub: Object.freeze([]),
    transportRequest: Object.freeze({
      command: prepared.command,
      args: prepared.args,
      cwd: prepared.cwd,
      env: prepared.env,
      stdinText: prepared.stdinText,
      timeoutMs: effectiveTimeoutMs,
      ...(input.maxOutputBytes === undefined ? {} : { maxOutputBytes: input.maxOutputBytes }),
    }),
    policyViolations: [],
    extraProblems: [],
  };
}

function buildPipelineReport(
  ctx: ExecutionContext,
  prepared: PreparedHarnessInvocation,
): PipelineExecutionReport {
  if (ctx.outcome === undefined || ctx.runResult === undefined) {
    throw new Error("Execution pipeline completed without outcome/runResult");
  }
  return Object.freeze({
    outcome: ctx.outcome,
    runResult: ctx.runResult,
    isolatedHomeDir: prepared.isolatedHomeDir,
    prepared,
    ...(ctx.parsedStream?.apiErrorStatus === undefined
      ? {}
      : { apiErrorStatus: ctx.parsedStream.apiErrorStatus }),
    ...(ctx.parsedStream?.limitRejected === undefined
      ? {}
      : { limitRejected: ctx.parsedStream.limitRejected }),
  });
}

function createTerminalExecutor(
  input: RunAgentPipelineInput,
  transport: ExecutionTransport,
  prepared: PreparedHarnessInvocation,
): (execCtx: ExecutionContext) => Promise<void> {
  const shouldLock = input.lockFileCommands ?? Boolean(input.verifyIsolation);
  const execute = async (execCtx: ExecutionContext) => {
    if (!shouldLock) {
      execCtx.transportResponse = await transport.execute(execCtx.transportRequest);
      return;
    }
    execCtx.transportResponse = await withFileCommandLock(
      { baseEnv: input.baseEnv, cliDir: input.cliDir, extraDirs: input.isolationLockDirs },
      async (lockedTargets) => {
        if (lockedTargets.length === 0) {
          return transport.execute(execCtx.transportRequest);
        }
        assertBwrapRoBindAvailable(input.isolationProbes?.spawn);
        const wrapped = wrapCommandWithBwrapRoBind(
          execCtx.transportRequest.command ?? "",
          execCtx.transportRequest.args ?? [],
          lockedTargets,
        );
        return transport.execute(Object.freeze({ ...execCtx.transportRequest, ...wrapped }));
      },
    );
  };
  return async (execCtx) => {
    const restoreCheckout = prepared.prepareCheckout?.();
    try {
      await execute(execCtx);
    } finally {
      restoreCheckout?.();
    }
  };
}

export function createExecutionPipeline(defaults?: ExecutionPipelineDefaults): {
  run(input: RunAgentPipelineInput): Promise<PipelineExecutionReport>;
} {
  return {
    async run(input: RunAgentPipelineInput): Promise<PipelineExecutionReport> {
      const { driver, provider } = resolvePipelineDriverAndProvider(input, defaults);
      assertAllowedEffectsMatched(input.invocation, input.allowedEffects ?? ["read-only"], driver);
      const promptText = prependStandingInstructions(
        loadPromptText(input) + describeMissingCheckTools(),
        input.standingInstructionsPath,
      );
      const jsonSchema = loadJsonSchema(input);
      const effectiveTimeoutMs = input.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
      const strictIsolation =
        Boolean(input.invocation.strictIsolation) || Boolean(input.verifyIsolation);

      if (input.verifyIsolation) {
        verifyDriverHostIsolation({
          driver,
          sandboxMode: input.invocation.sandbox.mode,
          authMode: input.invocation.credential.authMode,
          baseEnv: input.baseEnv,
          managedSettingsPath: input.managedSettingsPath,
          probes: input.isolationProbes,
        });
      }

      const prepared = driver.prepareInvocation({
        invocation: {
          ...input.invocation,
          stage: input.invocation.stage ?? input.stage,
          ...(strictIsolation ? { strictIsolation: true } : {}),
        },
        promptText,
        jsonSchema,
        mcpServers: input.mcpServers,
        mcpSecrets: input.mcpSecrets,
        allowedEffects: input.allowedEffects,
        baseEnv: input.baseEnv,
        tempRootDir: input.tempRootDir,
        allowInsecureLocalHttp: input.allowInsecureLocalHttp,
        timeoutMs: effectiveTimeoutMs,
        startedAtMs: Date.now(),
        runId: input.runId,
        enableProblemReportingMcp: input.enableProblemReportingMcp,
      });

      const transport = resolvePipelineTransport(input, defaults);
      const ctx = buildExecutionContext({
        input,
        defaults,
        driver,
        provider,
        prepared,
        jsonSchema,
        effectiveTimeoutMs,
      });
      const chain = composeMiddlewares(
        input.middlewares ?? defaults?.middlewares ?? DEFAULT_EXECUTION_MIDDLEWARES,
        createTerminalExecutor(input, transport, prepared),
      );

      try {
        await chain(ctx);
      } finally {
        if (!input.preserveIsolatedHome) {
          prepared.cleanup();
        }
      }

      return buildPipelineReport(ctx, prepared);
    },
  };
}
