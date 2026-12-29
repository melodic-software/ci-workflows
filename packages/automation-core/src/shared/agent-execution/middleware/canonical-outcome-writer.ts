import type {
  AgentExecutionResult,
  AgentOutcome,
  AgentUsage,
  HarnessProblemEntry,
} from "#shared/kernel/index.ts";
import { buildRunResult } from "#shared/telemetry/index.ts";

import { formatCanonicalTranscriptJsonl } from "../canonical-transcript.ts";
import {
  type ClassifiedExecutionFailure,
  classifyExecutionFailure,
} from "../failure-classifier.ts";
import { linesToMessages } from "../handoff-contract.ts";
import { scrubValueCredentials, writeOutputArtifact } from "../security.ts";
import { emptyAgentUsage } from "../stream-metadata.ts";
import { asRecord } from "../stream-state.ts";
import { collectScrubbedProblems } from "./harness-problem-collection.ts";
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
  if (ctx.webAccessProblem !== undefined) {
    return {
      status: "error",
      classified: classifyExecutionFailure({
        exitCode: 1,
        explicitFailureClass: "incomplete",
        explicitStopReason: "tool-error",
      }),
    };
  }
  return { status: "pass" };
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
