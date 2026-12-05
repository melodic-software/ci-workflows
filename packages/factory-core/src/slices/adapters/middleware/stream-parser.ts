/**
 * Stream parser middleware (`withStreamParser`):
 * Writes parent-owned isolated transcript & structured output artifacts (`0600`),
 * parses NDJSON/JSON streams for usage/turns/structured output, and classifies stream/exit errors.
 */

import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { err, ok } from "../../../shared/result.ts";
import { ADAPTER_OUTPUT_FILES } from "../adapter-constants.mjs";
import {
  scrubCredentials,
  writeIsolatedOutputFile,
} from "../adapter-security.mjs";
import type { AgentMiddleware } from "../pipeline-types.ts";
import { parseAgentStream } from "../stream-parser.mjs";
import { classifyExecutionFailure } from "./error-classifier.ts";

export interface StreamParserMiddlewareOptions {
  readonly outDirPrefix?: string;
  readonly providerLabel?: string;
}

/**
 * Parse scrubbed raw process stdout into isolated transcript/structured-output files,
 * token usage, turn counts, and structured failure classifications.
 * Passes direct `AgentAdapter` results through untouched when `ctx.rawExecution` is absent.
 */
export function withStreamParser(
  options: StreamParserMiddlewareOptions = {},
): AgentMiddleware {
  return async function streamParserMiddleware(ctx, next) {
    const innerResult = await next(ctx);
    const raw = ctx.rawExecution;
    if (raw === undefined) {
      return innerResult;
    }
    if (!innerResult.ok) {
      return innerResult;
    }

    const prefix = options.outDirPrefix ?? `factory-${ctx.providerId}-out-`;
    const providerLabel = options.providerLabel ?? ctx.providerId;
    const outDir = mkdtempSync(path.join(os.tmpdir(), prefix));
    const transcriptPath = writeIsolatedOutputFile(
      ADAPTER_OUTPUT_FILES.TRANSCRIPT,
      raw.stdout,
      outDir,
    );

    const parsed = parseAgentStream(raw.stdout);
    ctx.parsedStream = parsed;

    const failure = classifyExecutionFailure({
      providerLabel,
      rawExecution: raw,
      parsedStream: parsed,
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

    let structuredOutputPath: string | undefined;
    if (parsed.structuredOutput !== undefined) {
      const serialized = scrubCredentials(
        JSON.stringify(parsed.structuredOutput, null, 2),
        ctx.secretValues,
      );
      structuredOutputPath = writeIsolatedOutputFile(
        ADAPTER_OUTPUT_FILES.STRUCTURED_OUTPUT,
        serialized,
        outDir,
      );
    }

    return ok(
      Object.freeze(
        structuredOutputPath === undefined
          ? {
              transcriptPath,
              usage: parsed.usage,
              turnsUsed: parsed.turnsUsed,
            }
          : {
              structuredOutputPath,
              transcriptPath,
              usage: parsed.usage,
              turnsUsed: parsed.turnsUsed,
            },
      ),
    );
  };
}
