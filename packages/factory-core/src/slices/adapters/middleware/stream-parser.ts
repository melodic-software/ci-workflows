/**
 * Stream parser middleware (`withStreamParser`):
 * Writes parent-owned isolated transcript & structured output artifacts (`0600`),
 * parses NDJSON/JSON streams for usage/turns/structured output, and classifies stream/exit errors.
 */

import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { err, ok } from "#shared/result.ts";
import { ADAPTER_OUTPUT_FILES } from "../adapter-constants.mjs";
import {
  holdsCredential,
  scrubCredentials,
  writeIsolatedOutputFile,
} from "../adapter-security.mjs";
import type { AgentMiddleware } from "../pipeline-types.ts";
import { buildAdapterLegLogRecord } from "../stream-metadata.ts";
import { parseAgentStream } from "../stream-parser.mjs";
import { classifyExecutionFailure } from "./error-classifier.ts";

const REVIEW_LANES: ReadonlySet<string> = new Set([
  "code-review",
  "security-review",
  "spec-verify",
]);

/** Whether the CLI refused at least one document the agent submitted. */
function refusedDocument(
  messages: ReturnType<typeof parseAgentStream>["messages"],
): boolean {
  const documentCallIds = new Set<unknown>();
  for (const { message } of messages) {
    const content = (message as { content?: unknown } | undefined)?.content;
    for (const block of Array.isArray(content) ? content : []) {
      if (block?.type === "tool_use" && block.name === "StructuredOutput") {
        documentCallIds.add(block.id);
      } else if (
        block?.type === "tool_result" &&
        block.is_error === true &&
        documentCallIds.has(block.tool_use_id)
      ) {
        return true;
      }
    }
  }
  return false;
}

export interface StreamParserMiddlewareOptions {
  readonly outDirPrefix?: string;
  readonly providerLabel?: string;
  readonly lane?: string;
  readonly role?: string;
}

/**
 * Parse scrubbed raw process stdout into isolated transcript, JSON-array execution file,
 * credential-scanned leg log, structured-output file, token usage, turn counts, and
 * structured failure classifications.
 * Passes direct `AgentAdapter` results through untouched when `ctx.rawExecution` is absent.
 */
export function withStreamParser(
  options: StreamParserMiddlewareOptions = {},
): AgentMiddleware {
  return async function streamParserMiddleware(ctx, next) {
    const startedAt = new Date(
      ctx.trace.startTimeMs || Date.now(),
    ).toISOString();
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
    const outDir = ctx.outputDir ?? mkdtempSync(path.join(os.tmpdir(), prefix));
    ctx.outputDir = outDir;

    const transcriptPath = writeIsolatedOutputFile(
      ADAPTER_OUTPUT_FILES.TRANSCRIPT,
      raw.stdout,
      outDir,
    );

    const parsed = parseAgentStream(raw.stdout);
    ctx.parsedStream = parsed;

    const executionJson = JSON.stringify(parsed.messages);
    const executionFilePath = writeIsolatedOutputFile(
      ADAPTER_OUTPUT_FILES.EXECUTION,
      executionJson,
      outDir,
    );
    const executionFileClean = !holdsCredential(
      executionJson,
      ctx.secretValues,
    );

    const missingOutput: ReturnType<typeof classifyExecutionFailure> =
      ctx.request.jsonSchemaPath && parsed.structuredOutput === undefined
        ? {
            code: "other",
            message: `${providerLabel} ended without the requested structured output (stop reason: ${parsed.stopReason ?? "unknown"})`,
            retryable: false,
          }
        : null;
    const classified =
      classifyExecutionFailure({
        providerLabel,
        rawExecution: raw,
        parsedStream: parsed,
      }) ?? missingOutput;
    const failure =
      classified !== null &&
      (classified.code === "rate-limit" || classified.code === "credit-stop") &&
      refusedDocument(parsed.messages) &&
      parsed.structuredOutput === undefined &&
      REVIEW_LANES.has(options.lane ?? "")
        ? {
            ...classified,
            code: "other" as const,
            message: `${providerLabel} structured output was refused before the leg stopped (${classified.code}): ${classified.message}`,
          }
        : classified;

    const failureClass = failure?.code ?? "";
    const endedAt = new Date().toISOString();
    const logRecord = buildAdapterLegLogRecord({
      runId: process.env.GITHUB_RUN_ID ?? "",
      lane: options.lane ?? ctx.providerId,
      role: options.role ?? "",
      providerId: ctx.providerId,
      secretName: ctx.request.credential.secretName,
      model: ctx.request.model,
      modelsUsed: parsed.modelsUsed,
      startedAt,
      endedAt,
      durationMs: parsed.durationMs,
      exitCode: raw.exitCode,
      turnsUsed: parsed.turnsUsed,
      failureClass,
      resetsAt: parsed.resetsAt,
      costUsd: parsed.costUsd,
      usage: parsed.usage,
      cacheCreationTokens: parsed.cacheCreationTokens,
      rateLimitWindows: parsed.rateLimitWindows,
    });
    const logText = `${JSON.stringify(logRecord)}\n`;
    const logFile = holdsCredential(logText, ctx.secretValues)
      ? ""
      : writeIsolatedOutputFile(ADAPTER_OUTPUT_FILES.LEG_LOG, logText, outDir);

    ctx.metadata.transcriptPath = transcriptPath;
    ctx.metadata.executionFilePath = executionFilePath;
    ctx.metadata.executionFileClean = executionFileClean;
    ctx.metadata.logFile = logFile;
    ctx.metadata.modelsUsed = parsed.modelsUsed;
    ctx.metadata.resetsAt = parsed.resetsAt;
    ctx.metadata.turnsUsed = parsed.turnsUsed;
    ctx.metadata.durationMs = parsed.durationMs;
    ctx.metadata.costUsd = parsed.costUsd;
    ctx.metadata.cacheCreationTokens = parsed.cacheCreationTokens;
    if (parsed.stopReason !== null) {
      ctx.metadata.stopReason = parsed.stopReason;
    }

    if (failure !== null) {
      if (failure.handoffReason !== undefined) {
        ctx.metadata.handoffReason = failure.handoffReason;
      } else if (parsed.streamError?.status === 403) {
        ctx.metadata.noHandoff = true;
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
      Object.freeze({
        ...(structuredOutputPath !== undefined ? { structuredOutputPath } : {}),
        transcriptPath,
        executionFilePath,
        executionFileClean,
        ...(logFile !== "" ? { logFile } : {}),
        modelsUsed: parsed.modelsUsed,
        resetsAt: parsed.resetsAt,
        durationMs: parsed.durationMs,
        costUsd: parsed.costUsd,
        usage: parsed.usage,
        turnsUsed: parsed.turnsUsed,
      }),
    );
  };
}
