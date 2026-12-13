/**
 * Composable GoF Agent Middleware Pipeline (`createAgentPipeline`):
 * Chains cross-cutting adapter behaviors (W3C traceparent, OTel telemetry, external sandbox,
 * secret scrubbing, stream parsing, and closed error classification) as pure decorators
 * around thin single-responsibility provider adapters.
 */

import { readFileSync } from "node:fs";

import { err, ok } from "../../shared/result.ts";
import type {
  AgentAdapter,
  AgentInvocation,
  AgentOutcome,
  AgentUsage,
  Result,
  SandboxPolicy,
} from "../../shared/types.ts";
import { ADAPTER_ERROR_CODES } from "./adapter-constants.mjs";
import { SecurityGuardError } from "./adapter-security.mjs";
import { formatLimitsNotice } from "./limits-notice.ts";
import {
  classifyExecutionFailure,
  handoffReasonForFailureClass,
  withErrorClassifier,
} from "./middleware/error-classifier.ts";
import {
  assertExternalSandbox,
  withExternalSandbox,
} from "./middleware/external-sandbox.ts";
import {
  PROVIDER_GEN_AI_SYSTEM,
  withOtelTelemetry,
} from "./middleware/otel-telemetry.ts";
import { withOtlpReceiver } from "./middleware/otlp-receiver.ts";
import { withSecretScrub } from "./middleware/secret-scrub.ts";
import { withStreamParser } from "./middleware/stream-parser.ts";
import { withTraceContext } from "./middleware/trace-context.ts";
import type {
  AgentEnvironmentSetup,
  AgentMiddleware,
  AgentPipelineContext,
  AgentRawExecution,
  StandardAdapterDefinition,
  StandardAdapterOptions,
  TerminalAgentAdapter,
} from "./pipeline-types.ts";
import { runChildProcess } from "./process-runner.mjs";
import { withTranscriptSealing } from "./transcript-sealer.ts";

export type * from "./pipeline-types.ts";
export {
  assertExternalSandbox,
  classifyExecutionFailure,
  handoffReasonForFailureClass,
  PROVIDER_GEN_AI_SYSTEM,
  withErrorClassifier,
  withExternalSandbox,
  withOtelTelemetry,
  withOtlpReceiver,
  withSecretScrub,
  withStreamParser,
  withTraceContext,
  withTranscriptSealing,
};

const EMPTY_USAGE: AgentUsage = Object.freeze({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  contextWindowTokens: null,
});

const TIMEOUT_KILL_GRACE_MS = 300;

async function runWithOptionalTimeout(
  runWithSignal: (signal?: AbortSignal) => Promise<AgentRawExecution>,
  timeoutMs: number | undefined,
): Promise<AgentRawExecution> {
  if (
    timeoutMs === undefined ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0
  ) {
    return runWithSignal(undefined);
  }
  const controller = new AbortController();
  const executionPromise = runWithSignal(controller.signal);
  let mainTimer: ReturnType<typeof setTimeout> | undefined;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;

  const timeoutPromise = new Promise<AgentRawExecution>((resolve) => {
    mainTimer = setTimeout(() => {
      controller.abort();
      graceTimer = setTimeout(() => {
        resolve({ exitCode: 124, stdout: "", stderr: "", timedOut: true });
      }, TIMEOUT_KILL_GRACE_MS);
      graceTimer.unref?.();
    }, timeoutMs);
    mainTimer.unref?.();
  });

  try {
    const result = await Promise.race([executionPromise, timeoutPromise]);
    return controller.signal.aborted
      ? { ...result, exitCode: 124, timedOut: true }
      : result;
  } finally {
    if (mainTimer !== undefined) {
      clearTimeout(mainTimer);
    }
    if (graceTimer !== undefined) {
      clearTimeout(graceTimer);
    }
  }
}

/**
 * Create a baseline `AgentPipelineContext` for a single adapter invocation.
 */
function createInitialContext(
  terminalAdapter: TerminalAgentAdapter,
  request: AgentInvocation,
): AgentPipelineContext {
  return {
    providerId: terminalAdapter.providerId,
    request,
    secretValues:
      request.credential.value !== "" ? [request.credential.value] : [],
    trace: {
      traceparent: request.traceparent,
      traceId: "0".repeat(32),
      spanId: "0".repeat(16),
      parentSpanId: null,
      startTimeMs: Date.now(),
    },
    envOverrides: {},
    envUnsetPatterns: [],
    metadata: {},
  };
}

/**
 * Compose an ordered list of `AgentMiddleware` decorators around a terminal `AgentAdapter`.
 * Outer middlewares execute first on entry and last on exit (`middlewares[0]` is outermost).
 */
export function createAgentPipeline(
  middlewares: readonly AgentMiddleware[],
  terminalAdapter: TerminalAgentAdapter,
): AgentAdapter {
  const chain = [...middlewares];

  return Object.freeze({
    providerId: terminalAdapter.providerId,

    async prepareSandbox(policy: SandboxPolicy): Promise<Result<void>> {
      const hooks = chain.filter(
        (
          mw,
        ): mw is AgentMiddleware & {
          prepareSandbox: NonNullable<AgentMiddleware["prepareSandbox"]>;
        } => typeof mw.prepareSandbox === "function",
      );
      let index = -1;
      const dispatch = async (
        i: number,
        currentPolicy: SandboxPolicy,
      ): Promise<Result<void>> => {
        if (i <= index) {
          throw new Error("prepareSandbox next() called multiple times");
        }
        index = i;
        const hook = hooks[i];
        if (!hook) {
          return terminalAdapter.prepareSandbox(currentPolicy);
        }
        return hook.prepareSandbox(currentPolicy, (nextPolicy) =>
          dispatch(i + 1, nextPolicy),
        );
      };
      return dispatch(0, policy);
    },

    async invoke(request: AgentInvocation): Promise<Result<AgentOutcome>> {
      const ctx = createInitialContext(terminalAdapter, request);
      let index = -1;
      const dispatch = async (
        i: number,
        currentCtx: AgentPipelineContext,
      ): Promise<Result<AgentOutcome>> => {
        if (i <= index) {
          throw new Error("middleware next() called multiple times");
        }
        index = i;
        const mw = chain[i];
        if (!mw) {
          return terminalAdapter.invokeWithContext
            ? terminalAdapter.invokeWithContext(currentCtx)
            : terminalAdapter.invoke(currentCtx.request);
        }
        return mw(currentCtx, (nextCtx) => dispatch(i + 1, nextCtx));
      };
      return dispatch(0, ctx);
    },
  });
}

/**
 * Create a thin terminal adapter that spawns the resolved sandboxed CLI process
 * with stdin prompt piping, isolated environment cleanup, and optional timeout enforcement.
 */
export function createProcessTerminalAdapter(
  definition: StandardAdapterDefinition,
  options: StandardAdapterOptions = {},
): TerminalAgentAdapter {
  const binary = options.binary ?? definition.defaultBinary;
  const runProcess = options.runProcess ?? runChildProcess;

  const invokeWithContext = async (
    ctx: AgentPipelineContext,
  ): Promise<Result<AgentOutcome>> => {
    const prompt = readFileSync(ctx.request.promptPath, "utf8");
    const notice = definition.discloseLimits
      ? formatLimitsNotice(
          definition.discloseLimits.maxTurns ? ctx.request.maxTurns : undefined,
          options.timeoutMs,
        )
      : "";
    const promptText = notice === "" ? prompt : `${notice}\n\n${prompt}`;
    const target = ctx.sandboxCommand ??
      ctx.commandSpec ?? {
        command: binary,
        args: definition.buildArgs(ctx.request),
      };

    let envSetup: AgentEnvironmentSetup;
    try {
      envSetup = definition.prepareEnvironment(
        ctx.request,
        ctx.trace.traceparent,
      );
    } catch (error) {
      return err({
        code:
          error instanceof SecurityGuardError
            ? ADAPTER_ERROR_CODES.POLICY_DENIED
            : ADAPTER_ERROR_CODES.OTHER,
        message: error instanceof Error ? error.message : String(error),
        retryable: false,
      });
    }

    const env: Record<string, string> = { ...envSetup.env };
    for (const pattern of ctx.envUnsetPatterns) {
      for (const key of Object.keys(env)) {
        if (pattern.test(key)) delete env[key];
      }
    }
    Object.assign(env, ctx.envOverrides);

    try {
      const proc = await runWithOptionalTimeout(
        (signal) =>
          runProcess(target.command, target.args, {
            cwd: ctx.request.workingDir,
            env,
            stdinText: promptText,
            ...(signal !== undefined ? { signal } : {}),
            ...(options.timeoutMs !== undefined
              ? { timeoutMs: options.timeoutMs }
              : {}),
          }),
        options.timeoutMs,
      );
      ctx.rawExecution = Object.freeze(proc);
      return ok(
        Object.freeze({
          transcriptPath: "",
          usage: EMPTY_USAGE,
          turnsUsed: 0,
        }),
      );
    } catch (error) {
      return err({
        code: ADAPTER_ERROR_CODES.INFRA,
        message: error instanceof Error ? error.message : String(error),
        retryable: true,
      });
    } finally {
      envSetup.cleanup?.();
    }
  };

  return Object.freeze({
    providerId: definition.providerId,
    async prepareSandbox() {
      return ok(undefined);
    },
    async invoke(request: AgentInvocation) {
      return invokeWithContext(
        createInitialContext(
          {
            providerId: definition.providerId,
            prepareSandbox: async () => ok(undefined),
            invoke: async () =>
              err({
                code: ADAPTER_ERROR_CODES.OTHER,
                message: "unreachable",
                retryable: false,
              }),
          },
          request,
        ),
      );
    },
    invokeWithContext,
  });
}

/**
 * Assemble a complete production `AgentAdapter` from a thin `StandardAdapterDefinition`
 * wrapped in the standard GoF middleware pipeline.
 */
export function createStandardAgentAdapter(
  definition: StandardAdapterDefinition,
  options: StandardAdapterOptions = {},
): AgentAdapter {
  const binary = options.binary ?? definition.defaultBinary;
  const withCommandSpec: AgentMiddleware = async (ctx, next) => {
    try {
      ctx.commandSpec = Object.freeze({
        command: binary,
        args: definition.buildArgs(ctx.request),
      });
    } catch (error) {
      return err({
        code:
          error instanceof SecurityGuardError
            ? ADAPTER_ERROR_CODES.POLICY_DENIED
            : ADAPTER_ERROR_CODES.OTHER,
        message: error instanceof Error ? error.message : String(error),
        retryable: false,
      });
    }
    return next(ctx);
  };

  const middlewares: AgentMiddleware[] = [
    withTraceContext({
      ...(options.now !== undefined ? { now: options.now } : {}),
    }),
    withOtelTelemetry({
      ...(options.lane !== undefined ? { lane: options.lane } : {}),
      ...(options.legId !== undefined ? { legId: options.legId } : {}),
      ...(options.onTelemetry !== undefined
        ? { onTelemetry: options.onTelemetry }
        : {}),
      ...(options.otelOutputFile !== undefined
        ? { otelOutputFile: options.otelOutputFile }
        : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
    }),
    ...(options.sealTranscript !== undefined
      ? [withTranscriptSealing(options.sealTranscript)]
      : []),
    ...(options.enableOtlpReceiver === true
      ? [withOtlpReceiver(options.otlpReceiverOptions)]
      : []),
    withCommandSpec,
    withExternalSandbox({
      providerId: definition.providerId,
      providerLabel: definition.providerLabel,
      requireExternal: definition.requireExternalSandbox,
      ...(definition.egressDescription !== undefined
        ? { egressDescription: definition.egressDescription }
        : {}),
      binary,
      ...(definition.fixedArgs !== undefined
        ? { fixedArgs: definition.fixedArgs }
        : {}),
      ...(options.hasBwrap !== undefined ? { hasBwrap: options.hasBwrap } : {}),
    }),
    withErrorClassifier({ providerLabel: definition.providerLabel }),
    withStreamParser({
      outDirPrefix: definition.outDirPrefix,
      providerLabel: definition.providerLabel,
      ...(options.lane !== undefined ? { lane: options.lane } : {}),
      ...(options.role !== undefined ? { role: options.role } : {}),
    }),
    withSecretScrub(),
    ...(options.middlewares ?? []),
  ];

  return createAgentPipeline(
    middlewares,
    createProcessTerminalAdapter(definition, options),
  );
}
