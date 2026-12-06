/**
 * Error classifier middleware (`withErrorClassifier`):
 * Maps timeouts, stream-level errors, and non-zero process exits into closed `FailureClass`
 * values and closed handoff reasons (`credit-stop` | `limit-stop` | `auth`).
 */

import { err } from "../../../shared/result.ts";
import type { FailureClass, FailureDetail } from "../../../shared/types.ts";
import { ADAPTER_ERROR_CODES } from "../adapter-constants.mjs";
import type { AgentMiddleware, AgentRawExecution } from "../pipeline-types.ts";
import {
  classifyStreamError,
  type parseAgentStream,
} from "../stream-parser.mjs";

export type HandoffReason = "credit-stop" | "limit-stop" | "auth";

export interface ClassifiedExecutionFailure extends FailureDetail {
  readonly handoffReason?: HandoffReason;
}

export interface ErrorClassifierMiddlewareOptions {
  readonly providerLabel?: string;
}

/**
 * Map a closed `FailureClass` to its closed handoff reason token, if handoff-eligible.
 */
export function handoffReasonForFailureClass(
  code: FailureClass,
): HandoffReason | undefined {
  if (code === "credit-stop") return "credit-stop";
  if (code === "rate-limit") return "limit-stop";
  if (code === "auth") return "auth";
  return undefined;
}

/**
 * Classify a process execution failure from timeout state, parsed stream errors, or stderr.
 * Returns `null` when execution succeeded (`exitCode === 0`, no stream error, not timed out).
 */
export function classifyExecutionFailure(params: {
  readonly providerLabel: string;
  readonly rawExecution: AgentRawExecution;
  readonly parsedStream?: ReturnType<typeof parseAgentStream>;
}): ClassifiedExecutionFailure | null {
  const { providerLabel, rawExecution, parsedStream } = params;

  if (rawExecution.timedOut === true) {
    return Object.freeze({
      code: "timeout",
      message: `${providerLabel} timed out before completing`,
      retryable: true,
    });
  }

  if (parsedStream?.streamError) {
    const { code, message, retryable, handoffReason } =
      parsedStream.streamError;
    return Object.freeze({
      code,
      message,
      retryable,
      ...(handoffReason !== undefined ? { handoffReason } : {}),
    });
  }

  if (rawExecution.exitCode !== 0) {
    const trimmedStderr = rawExecution.stderr.trim();
    if (trimmedStderr !== "") {
      const classified = classifyStreamError(trimmedStderr);
      if (classified.code !== "other") {
        return Object.freeze({
          code: classified.code,
          message: trimmedStderr,
          retryable: classified.retryable,
          ...(classified.handoffReason !== undefined
            ? { handoffReason: classified.handoffReason }
            : {}),
        });
      }
    }
    return Object.freeze({
      code: ADAPTER_ERROR_CODES.OTHER,
      message:
        trimmedStderr ||
        `${providerLabel} exited with code ${String(rawExecution.exitCode)}`,
      retryable: false,
    });
  }

  return null;
}

/**
 * Compose uniform failure and handoff-reason classification around adapter invocations.
 */
export function withErrorClassifier(
  options: ErrorClassifierMiddlewareOptions = {},
): AgentMiddleware {
  return async function errorClassifierMiddleware(ctx, next) {
    const result = await next(ctx);
    const providerLabel = options.providerLabel ?? ctx.providerId;

    if (result.ok && ctx.rawExecution !== undefined) {
      const failure = classifyExecutionFailure({
        providerLabel,
        rawExecution: ctx.rawExecution,
        ...(ctx.parsedStream !== undefined
          ? { parsedStream: ctx.parsedStream }
          : {}),
      });
      if (failure !== null) {
        if (failure.handoffReason !== undefined) {
          ctx.metadata.handoffReason = failure.handoffReason;
        }
        return err({
          code: failure.code,
          message: failure.message,
          retryable: failure.retryable,
        });
      }
      return result;
    }

    if (!result.ok && ctx.metadata.noHandoff !== true) {
      const reason =
        (ctx.metadata.handoffReason as HandoffReason | undefined) ??
        handoffReasonForFailureClass(result.error.code);
      if (reason !== undefined) {
        ctx.metadata.handoffReason = reason;
      }
    }

    return result;
  };
}
