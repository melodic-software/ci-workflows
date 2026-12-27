import path from "node:path";

import type {
  AgentExecutionResult,
  AgentOutcome,
  AgentUsage,
  HarnessProblemEntry,
} from "#shared/kernel/index.ts";
import {
  buildRunResult,
  HARNESS_PROBLEMS_SINK_RELATIVE_PATH,
  isHarnessProblemV1,
  readHarnessProblemsJsonlFile,
  sanitizeHarnessProblemV1,
} from "#shared/telemetry/index.ts";

import { formatCanonicalTranscriptJsonl } from "../canonical-transcript.ts";
import {
  type ClassifiedExecutionFailure,
  classifyExecutionFailure,
} from "../failure-classifier.ts";
import { linesToMessages } from "../handoff-contract.ts";
import { scrubCredentials, scrubValueCredentials, writeOutputArtifact } from "../security.ts";
import { emptyAgentUsage } from "../stream-metadata.ts";
import { asRecord } from "../stream-state.ts";
import type { ExecutionContext, ExecutionMiddleware } from "./types.ts";

const REVIEW_STAGES: ReadonlySet<string> = new Set([
  "code-review",
  "security-review",
  "spec-verify",
]);

function holdsReviewPass(ctx: ExecutionContext): boolean {
  return (
    ctx.stage !== "spec-verify" &&
    REVIEW_STAGES.has(ctx.stage) &&
    asRecord(ctx.validatedStructuredOutput)?.verdict === "pass"
  );
}

function stoppedAtLimitAfterRefusedDocument(
  ctx: ExecutionContext,
  classified: ClassifiedExecutionFailure,
): boolean {
  return (
    (classified.failureClass === "rate-limit" || classified.failureClass === "credit-stop") &&
    (Boolean(ctx.parsedStream?.documentRefused) ||
      ctx.parsedStream?.structuredOutput !== undefined) &&
    ctx.validatedStructuredOutput === undefined &&
    REVIEW_STAGES.has(ctx.stage)
  );
}

function resolveFailureClassification(ctx: ExecutionContext): {
  readonly status: AgentExecutionResult["status"];
  readonly classified?: ClassifiedExecutionFailure | undefined;
} {
  const resp = ctx.transportResponse;
  const reachedTurnCap = ctx.parsedStream?.stopReasonHint === "max-turns" && !resp?.timedOut;
  if (ctx.schemaValidationError !== undefined && !reachedTurnCap) {
    return {
      status: "error",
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
      failureClassificationPolicy: ctx.driver?.failureClassificationPolicy,
      exitCode: resp.exitCode,
      stderr: resp.stderr,
      timedOut: resp.timedOut,
      outputCut: resp.outputCut,
      harnessProblems: ctx.parsedStream?.harnessProblems,
      apiErrorStatus: ctx.parsedStream?.apiErrorStatus,
      limitRejected: ctx.parsedStream?.limitRejected,
    });
    const status = classified.stopReason === "cancelled" ? "cancelled" : "error";
    if (stoppedAtLimitAfterRefusedDocument(ctx, classified)) {
      ctx.extraProblems.push(
        `the structured output was refused before the leg stopped (${classified.failureClass})`,
      );
      return {
        status,
        classified: { ...classified, failureClass: "schema-invalid" },
      };
    }
    return { status, classified };
  }
  return { status: "pass" };
}

const ZERO_TURN_STDERR_MAX_CHARS = 220;

export { HARNESS_PROBLEMS_SINK_RELATIVE_PATH };

export function readMidRunHarnessProblems(
  workingDir: string,
  scrubText?: (text: string) => string,
): readonly HarnessProblemEntry[] {
  return readHarnessProblemsJsonlFile(
    workingDir,
    HARNESS_PROBLEMS_SINK_RELATIVE_PATH,
    undefined,
    scrubText,
  );
}

function sanitizeStructuredProblemEntry(
  entry: unknown,
  secretsToScrub: readonly string[],
): HarnessProblemEntry | null {
  if (typeof entry === "string") {
    const scrubbed = scrubCredentials(entry, secretsToScrub).trim();
    return scrubbed === "" ? null : scrubbed;
  }
  if (!isHarnessProblemV1(entry)) return null;
  const scrubbed = scrubProblemEntry(entry, secretsToScrub);
  return typeof scrubbed === "string" ? null : sanitizeHarnessProblemV1(scrubbed);
}

function readStructuredHarnessProblems(
  output: unknown,
  secretsToScrub: readonly string[],
): readonly HarnessProblemEntry[] {
  const raw = asRecord(output)?.harness_problems;
  if (!Array.isArray(raw)) return [];
  const entries: HarnessProblemEntry[] = [];
  for (const entry of raw) {
    const cleaned = sanitizeStructuredProblemEntry(entry, secretsToScrub);
    if (cleaned !== null) entries.push(cleaned);
  }
  return entries;
}

function scrubProblemEntry(
  entry: HarnessProblemEntry,
  secretsToScrub: readonly string[],
  trustedMeta?: { readonly runId?: string | undefined; readonly stage?: string | undefined },
): HarnessProblemEntry {
  if (typeof entry === "string") {
    return scrubCredentials(entry, secretsToScrub);
  }
  const runId = trustedMeta?.runId ?? entry.runId;
  const stage = trustedMeta?.stage ?? entry.stage;
  return Object.freeze({
    ...entry,
    ...(entry.tool === undefined ? {} : { tool: scrubCredentials(entry.tool, secretsToScrub) }),
    summary: scrubCredentials(entry.summary, secretsToScrub),
    ...(runId === undefined ? {} : { runId: scrubCredentials(runId, secretsToScrub) }),
    ...(stage === undefined ? {} : { stage: scrubCredentials(stage, secretsToScrub) }),
  });
}

function problemDedupeKey(entry: HarnessProblemEntry): string {
  const summary = typeof entry === "string" ? entry : entry.summary;
  return summary.trim().replace(/\s+/gu, " ").toLowerCase();
}

function deduplicateProblems(
  entries: readonly HarnessProblemEntry[],
): readonly HarnessProblemEntry[] {
  const indexByKey = new Map<string, number>();
  const unique: HarnessProblemEntry[] = [];
  for (const entry of entries) {
    const key = problemDedupeKey(entry);
    if (key === "") continue;
    const existingIdx = indexByKey.get(key);
    if (existingIdx === undefined) {
      indexByKey.set(key, unique.length);
      unique.push(entry);
    } else if (typeof unique[existingIdx] === "string" && typeof entry !== "string") {
      unique[existingIdx] = entry;
    }
  }
  return Object.freeze(unique);
}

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

export function updateRunResult(
  ctx: ExecutionContext,
  { artifacts, ...fields }: Partial<AgentExecutionResult>,
): void {
  if (ctx.runResult === undefined) return;
  ctx.runResult = Object.freeze({
    ...ctx.runResult,
    ...fields,
    artifacts: Object.freeze({ ...ctx.runResult.artifacts, ...artifacts }),
  });
  writeOutputArtifact(ctx.outputDir, "run-result.v1.json", JSON.stringify(ctx.runResult, null, 2));
}

function collectScrubbedProblems(
  ctx: ExecutionContext,
  passDropped: boolean,
  scrubbedOutput: unknown,
): readonly HarnessProblemEntry[] {
  const structuredProblemSource =
    scrubbedOutput === undefined ? ctx.parsedStream?.structuredOutput : scrubbedOutput;
  const scrub = (text: string): string => scrubCredentials(text, ctx.secretsToScrub);
  const mcpSink = ctx.prepared.harnessProblemsSinkPath;
  const mcpProblems = mcpSink
    ? readHarnessProblemsJsonlFile(path.dirname(mcpSink), path.basename(mcpSink), undefined, scrub)
    : [];
  const trustedMeta = { runId: ctx.runId, stage: ctx.stage };
  const deterministic: HarnessProblemEntry[] = [
    ...(ctx.transportResponse?.outputCut
      ? ["the harness output passed the size cap and was cut"]
      : []),
    ...(passDropped ? ["the leg did not succeed, so its passing review is not used"] : []),
    ...ctx.workspaceViolations,
    ...ctx.extraProblems,
    ...zeroTurnExitProblems(ctx),
    ...(ctx.schemaValidationError === undefined ? [] : [ctx.schemaValidationError]),
  ].map((entry) => scrubProblemEntry(entry, ctx.secretsToScrub));
  const agentReported: HarnessProblemEntry[] = [
    ...mcpProblems,
    ...readMidRunHarnessProblems(ctx.invocation.workingDir, scrub),
    ...readStructuredHarnessProblems(structuredProblemSource, ctx.secretsToScrub),
    ...(ctx.parsedStream?.harnessProblems ?? []),
  ].map((entry) => scrubProblemEntry(entry, ctx.secretsToScrub, trustedMeta));
  return deduplicateProblems([...deterministic, ...agentReported]);
}

function optionalField<K extends string, V>(key: K, value: V | undefined): Record<K, V> | object {
  return value === undefined ? {} : { [key]: value };
}

function buildCanonicalAgentOutcome(params: {
  readonly ctx: ExecutionContext;
  readonly transcriptPath: string;
  readonly transcriptJsonPath: string | undefined;
  readonly canonicalTranscriptPath: string;
  readonly logFile: string | undefined;
  readonly structuredOutputPath: string | undefined;
  readonly scrubbedOutput: unknown;
  readonly rawProblems: readonly HarnessProblemEntry[];
  readonly classified: ClassifiedExecutionFailure | undefined;
}): AgentOutcome {
  const { ctx, scrubbedOutput, rawProblems, classified } = params;
  const parsedUsage: AgentUsage = ctx.parsedStream?.usage ?? emptyAgentUsage();
  const durationMs = ctx.durationMs ?? ctx.parsedStream?.durationMs ?? 0;
  const modelsUsed = ctx.parsedStream?.modelsUsed;

  return Object.freeze({
    transcriptPath: params.transcriptPath,
    canonicalTranscriptPath: params.canonicalTranscriptPath,
    ...optionalField("transcriptJsonPath", params.transcriptJsonPath),
    ...optionalField("logFile", params.logFile),
    ...optionalField("structuredOutputPath", params.structuredOutputPath),
    ...optionalField("structuredOutput", scrubbedOutput),
    ...optionalField("patchPath", ctx.patchPath),
    ...(modelsUsed !== undefined && modelsUsed.length > 0 ? { modelsUsed } : {}),
    resetsAt: ctx.parsedStream?.resetsAt ?? null,
    durationMs,
    costUsd: ctx.parsedStream?.costUsd ?? null,
    usage: parsedUsage,
    turnsUsed: ctx.parsedStream?.turnsUsed ?? 0,
    stopReason: classified?.stopReason ?? "completed",
    ...optionalField("handoffReason", classified?.handoffReason),
    ...(rawProblems.length > 0 ? { harnessProblems: rawProblems } : {}),
    ...optionalField("discloseLimits", ctx.prepared.discloseLimits),
  });
}

export const withCanonicalOutcomeWriter: ExecutionMiddleware = async (ctx, next) => {
  await next();

  const stdout = ctx.transportResponse?.stdout ?? "";
  const transcriptPath = writeOutputArtifact(ctx.outputDir, "transcript.jsonl", stdout);
  const transcriptJsonPath = ctx.writeTranscriptJson
    ? writeOutputArtifact(ctx.outputDir, "transcript.json", JSON.stringify(linesToMessages(stdout)))
    : undefined;
  const logFile =
    (ctx.writeLogFile || ctx.liveLog) && ctx.liveLogLines !== undefined
      ? writeOutputArtifact(ctx.outputDir, "execution.log", ctx.liveLogLines.join(""))
      : undefined;
  const canonicalText = formatCanonicalTranscriptJsonl(ctx.parsedStream?.canonicalEvents ?? []);
  const canonicalTranscriptPath = writeOutputArtifact(
    ctx.outputDir,
    "canonical-transcript.v1.jsonl",
    canonicalText,
  );

  const verdict = resolveFailureClassification(ctx);
  ctx.classifiedFailure = verdict.classified;
  const passDropped = verdict.status !== "pass" && holdsReviewPass(ctx);
  const scrubbedOutput =
    ctx.validatedStructuredOutput !== undefined && !passDropped
      ? scrubValueCredentials(ctx.validatedStructuredOutput, ctx.secretsToScrub)
      : undefined;
  const structuredOutputPath =
    scrubbedOutput === undefined
      ? undefined
      : writeOutputArtifact(
          ctx.outputDir,
          "structured-output.json",
          JSON.stringify(scrubbedOutput, null, 2),
        );

  const rawProblems = collectScrubbedProblems(ctx, passDropped, scrubbedOutput);
  const outcome = buildCanonicalAgentOutcome({
    ctx,
    transcriptPath,
    transcriptJsonPath,
    canonicalTranscriptPath,
    logFile,
    structuredOutputPath,
    scrubbedOutput,
    rawProblems,
    classified: verdict.classified,
  });

  const answeringModel = outcome.modelsUsed?.[0];
  const judgeProvenance =
    ctx.judgeProvenance !== undefined && answeringModel !== undefined
      ? { ...ctx.judgeProvenance, resolvedModelId: answeringModel }
      : ctx.judgeProvenance;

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
    judgeProvenance,
    workItemRef: ctx.workItemRef,
    changeRef: ctx.changeRef,
    delivery: ctx.delivery,
    recovery: ctx.recovery,
    rework: ctx.rework,
  });

  const runResultPath = writeOutputArtifact(
    ctx.outputDir,
    "run-result.v1.json",
    JSON.stringify(runResult, null, 2),
  );

  ctx.runResult = runResult;
  ctx.outcome = Object.freeze({ ...outcome, runResultPath });
};
