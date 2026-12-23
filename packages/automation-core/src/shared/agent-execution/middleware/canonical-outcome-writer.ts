/**
 * Step 4 middleware: replaces legacy `withErrorClassifier` ordering bug and `classify.cjs`
 * by writing canonical `transcript.jsonl`, `canonical-transcript.v1.jsonl`,
 * `structured-output.json`, and `run-result.v1.json` strictly AFTER scrubbing and Ajv validation.
 */

import fs from "node:fs";
import path from "node:path";
import type {
  AgentExecutionResult,
  AgentOutcome,
  AgentUsage,
  StopReason,
} from "#shared/kernel/index.ts";
import { buildRunResult } from "#shared/telemetry/index.ts";
import { formatCanonicalTranscriptJsonl } from "../canonical-transcript.ts";
import {
  type ClassifiedExecutionFailure,
  classifyExecutionFailure,
  handoffReasonForFailureClass,
} from "../failure-classifier.ts";
import {
  scrubCredentials,
  scrubValueCredentials,
  writeIsolatedOutputFile,
} from "../security.ts";
import { emptyAgentUsage } from "../stream-metadata.ts";
import { asRecord } from "../stream-state.ts";
import type { ExecutionContext, ExecutionMiddleware } from "./types.ts";

const REVIEW_STAGES: ReadonlySet<string> = new Set([
  "code-review",
  "security-review",
  "spec-verify",
]);

/** The `spec-verify` reducer reads the job result itself. */
function holdsReviewPass(ctx: ExecutionContext): boolean {
  return (
    ctx.stage !== "spec-verify" &&
    REVIEW_STAGES.has(ctx.stage) &&
    asRecord(ctx.validatedStructuredOutput)?.verdict === "pass"
  );
}

/** The harness refused the document, or it fails the stage schema. */
function stoppedAtLimitAfterRefusedDocument(
  ctx: ExecutionContext,
  classified: ClassifiedExecutionFailure,
): boolean {
  return (
    (classified.failureClass === "rate-limit" ||
      classified.failureClass === "credit-stop") &&
    (Boolean(ctx.parsedStream?.documentRefused) ||
      ctx.parsedStream?.structuredOutput !== undefined) &&
    ctx.validatedStructuredOutput === undefined &&
    REVIEW_STAGES.has(ctx.stage)
  );
}

function resolveFailureClassification(ctx: ExecutionContext): {
  readonly status: AgentExecutionResult["status"];
  readonly classified?: ClassifiedExecutionFailure | undefined;
  readonly stopReason: StopReason;
} {
  const resp = ctx.transportResponse;
  const reachedTurnCap =
    ctx.parsedStream?.stopReasonHint === "max-turns" && !resp?.timedOut;
  if (ctx.schemaValidationError !== undefined && !reachedTurnCap) {
    return {
      status: "error",
      stopReason: "schema-invalid",
      classified: classifyExecutionFailure({
        exitCode: resp?.exitCode ?? 1,
        explicitFailureClass: "schema-invalid",
        explicitStopReason: "schema-invalid",
      }),
    };
  }
  if (ctx.workspaceViolations.length > 0) {
    return {
      status: "fail",
      stopReason: "policy-blocked",
      classified: classifyExecutionFailure({
        exitCode: 1,
        explicitFailureClass: "policy-denied",
        explicitStopReason: "policy-blocked",
      }),
    };
  }
  if (reachedTurnCap) {
    return {
      status: "error",
      stopReason: "max-turns",
      classified: classifyExecutionFailure({
        exitCode: resp?.exitCode ?? 0,
        explicitFailureClass: "max-turns",
        explicitStopReason: "max-turns",
      }),
    };
  }
  if (resp !== undefined && (resp.exitCode !== 0 || resp.timedOut)) {
    const classified = classifyExecutionFailure({
      harness: ctx.prepared.harness,
      exitCode: resp.exitCode,
      stderr: resp.stderr,
      timedOut: resp.timedOut,
      outputCut: resp.outputCut,
      harnessProblems: ctx.parsedStream?.harnessProblems,
      apiErrorStatus: ctx.parsedStream?.apiErrorStatus,
      limitRejected: ctx.parsedStream?.limitRejected,
    });
    const status =
      classified.stopReason === "cancelled" ? "cancelled" : "error";
    if (stoppedAtLimitAfterRefusedDocument(ctx, classified)) {
      ctx.extraProblems.push(
        `the structured output was refused before the leg stopped (${classified.failureClass})`,
      );
      return {
        status,
        stopReason: classified.stopReason,
        classified: { ...classified, failureClass: "schema-invalid" },
      };
    }
    return { status, stopReason: classified.stopReason, classified };
  }
  return { status: "pass", stopReason: "completed" };
}

const ZERO_TURN_STDERR_MAX_CHARS = 220;
const MAX_SINK_BYTES = 64 * 1024;
const MAX_SINK_PROBLEMS = 10;

export const HARNESS_PROBLEMS_SINK_RELATIVE_PATH =
  ".automation-context/harness-problems.jsonl";

function extractJsonProblemText(parsed: unknown): string {
  if (typeof parsed === "string") return parsed.trim();
  const rec = asRecord(parsed);
  if (rec === null) return "";
  if (typeof rec.problem === "string") return rec.problem.trim();
  if (typeof rec.message === "string") return rec.message.trim();
  return "";
}

function parseHarnessProblemLine(line: string): string {
  const trimmed = line.trim();
  if (trimmed === "") return "";
  if (!trimmed.startsWith("{") && !trimmed.startsWith('"')) {
    return trimmed;
  }
  try {
    return extractJsonProblemText(JSON.parse(trimmed));
  } catch {
    return trimmed;
  }
}

/** Reads append-only mid-run harness problems written to `.automation-context/harness-problems.jsonl`. */
export function readMidRunHarnessProblems(
  workingDir: string,
): readonly string[] {
  if (workingDir.trim() === "") return [];
  const sinkPath = path.resolve(
    workingDir,
    HARNESS_PROBLEMS_SINK_RELATIVE_PATH,
  );
  let realRoot: string;
  let realSink: string;
  try {
    const stat = fs.lstatSync(sinkPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0) {
      return [];
    }
    realRoot = fs.realpathSync(workingDir);
    realSink = fs.realpathSync(sinkPath);
  } catch {
    return [];
  }
  if (!realSink.startsWith(`${realRoot}${path.sep}`)) {
    return [];
  }
  let rawText: string;
  try {
    const fd = fs.openSync(realSink, "r");
    try {
      const buf = Buffer.alloc(MAX_SINK_BYTES);
      const bytesRead = fs.readSync(fd, buf, 0, MAX_SINK_BYTES, 0);
      rawText = buf.subarray(0, bytesRead).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
  const problems: string[] = [];
  for (const line of rawText.split(/\r?\n/u)) {
    const entry = parseHarnessProblemLine(line);
    if (entry !== "") {
      problems.push(entry);
    }
    if (problems.length >= MAX_SINK_PROBLEMS) {
      break;
    }
  }
  return problems;
}

function readStructuredHarnessProblems(output: unknown): readonly string[] {
  const rec = asRecord(output);
  const raw = rec?.harness_problems;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

/** Describe a non-zero harness exit before its first turn by its first stderr error line. */
function zeroTurnExitProblems(ctx: ExecutionContext): readonly string[] {
  const resp = ctx.transportResponse;
  if (
    resp === undefined ||
    resp.exitCode === 0 ||
    resp.timedOut ||
    (ctx.parsedStream?.turnsUsed ?? 0) > 0
  ) {
    return [];
  }
  const lines = resp.stderr
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const line = lines.find((entry) => /error\b/iu.test(entry)) ?? lines[0];
  return [
    line === undefined
      ? `harness exited with status ${resp.exitCode} before its first turn and wrote nothing to stderr`
      : `harness exited with status ${resp.exitCode} before its first turn: ${line.slice(0, ZERO_TURN_STDERR_MAX_CHARS)}`,
  ];
}

export const withCanonicalOutcomeWriter: ExecutionMiddleware = async (
  ctx,
  next,
) => {
  await next();

  const stdout = ctx.transportResponse?.stdout ?? "";
  const transcriptPath = writeIsolatedOutputFile(
    ctx.outputDir,
    path.join(ctx.outputDir, "transcript.jsonl"),
    stdout,
    0o600,
  );

  const canonicalText = formatCanonicalTranscriptJsonl(
    ctx.parsedStream?.canonicalEvents ?? [],
  );
  const canonicalTranscriptPath = writeIsolatedOutputFile(
    ctx.outputDir,
    path.join(ctx.outputDir, "canonical-transcript.v1.jsonl"),
    canonicalText,
    0o600,
  );

  const verdict = resolveFailureClassification(ctx);
  ctx.classifiedFailure = verdict.classified;
  const passDropped = verdict.status !== "pass" && holdsReviewPass(ctx);

  let structuredOutputPath: string | undefined;
  const scrubbedOutput =
    ctx.validatedStructuredOutput !== undefined && !passDropped
      ? scrubValueCredentials(ctx.validatedStructuredOutput, ctx.secretsToScrub)
      : undefined;
  if (scrubbedOutput !== undefined) {
    structuredOutputPath = writeIsolatedOutputFile(
      ctx.outputDir,
      path.join(ctx.outputDir, "structured-output.json"),
      JSON.stringify(scrubbedOutput, null, 2),
      0o600,
    );
  }

  const parsedUsage: AgentUsage = ctx.parsedStream?.usage ?? emptyAgentUsage();
  const durationMs = ctx.durationMs ?? ctx.parsedStream?.durationMs ?? 0;
  const mergedRawProblems = [
    ...(ctx.transportResponse?.outputCut
      ? ["the harness output passed the size cap and was cut"]
      : []),
    ...(passDropped
      ? ["the leg did not succeed, so its passing review is not used"]
      : []),
    ...readStructuredHarnessProblems(scrubbedOutput),
    ...readMidRunHarnessProblems(ctx.invocation.workingDir),
    ...(ctx.parsedStream?.harnessProblems ?? []),
    ...ctx.workspaceViolations,
    ...ctx.extraProblems,
    ...zeroTurnExitProblems(ctx),
    ...(ctx.schemaValidationError !== undefined
      ? [ctx.schemaValidationError]
      : []),
  ].map((line) => scrubCredentials(line, ctx.secretsToScrub));
  const rawProblems = [...new Set(mergedRawProblems)];

  const handoffReason =
    verdict.classified?.handoffReason ??
    handoffReasonForFailureClass(verdict.classified?.failureClass);

  const outcome: AgentOutcome = Object.freeze({
    transcriptPath,
    canonicalTranscriptPath,
    ...(structuredOutputPath !== undefined ? { structuredOutputPath } : {}),
    ...(scrubbedOutput !== undefined
      ? { structuredOutput: scrubbedOutput }
      : {}),
    ...(ctx.patchPath !== undefined ? { patchPath: ctx.patchPath } : {}),
    ...(ctx.parsedStream !== undefined && ctx.parsedStream.modelsUsed.length > 0
      ? { modelsUsed: ctx.parsedStream.modelsUsed }
      : {}),
    resetsAt: ctx.parsedStream?.resetsAt ?? null,
    durationMs,
    costUsd: ctx.parsedStream?.costUsd ?? null,
    usage: parsedUsage,
    turnsUsed: ctx.parsedStream?.turnsUsed ?? 0,
    stopReason: verdict.stopReason,
    ...(handoffReason !== undefined ? { handoffReason } : {}),
    ...(rawProblems.length > 0
      ? { harnessProblems: Object.freeze(rawProblems) }
      : {}),
    ...(ctx.prepared.discloseLimits !== undefined
      ? { discloseLimits: ctx.prepared.discloseLimits }
      : {}),
  });

  const answeringModel = outcome.modelsUsed?.[0];
  const runResult = buildRunResult({
    runId: ctx.runId,
    runAttempt: ctx.runAttempt,
    traceparent: ctx.traceContext?.traceparent ?? ctx.invocation.traceparent,
    capability: ctx.capability,
    stage: ctx.stage,
    status: verdict.status,
    failureClass: verdict.classified?.failureClass,
    harness: ctx.harness,
    provider: ctx.provider,
    model: ctx.invocation.model,
    authMode: ctx.invocation.credential.authMode,
    routing: ctx.routing,
    outcome,
    maxTurns: ctx.invocation.maxTurns,
    judgeProvenance:
      ctx.judgeProvenance !== undefined && answeringModel !== undefined
        ? { ...ctx.judgeProvenance, resolvedModelId: answeringModel }
        : ctx.judgeProvenance,
    workItemRef: ctx.workItemRef,
    changeRef: ctx.changeRef,
    delivery: ctx.delivery,
    recovery: ctx.recovery,
    rework: ctx.rework,
  });

  const runResultPath = writeIsolatedOutputFile(
    ctx.outputDir,
    path.join(ctx.outputDir, "run-result.v1.json"),
    JSON.stringify(runResult, null, 2),
    0o600,
  );

  ctx.runResult = runResult;
  ctx.outcome = Object.freeze({ ...outcome, runResultPath });
};
