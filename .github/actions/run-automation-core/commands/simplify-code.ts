/**
 * `simplify-code` planning and result-evaluation subcommand for `run-automation-core`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  evaluateSimplifyCadence,
  evaluateSimplifyResult,
  type SimplifyTrigger,
  selectSimplifyTargets,
} from "#automation-core";
import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { loadWorkspaceConfig, readOptionalPayload } from "./shared.ts";
import { toStringArray } from "./work-wip-normalize.ts";

function planSimplifyExecution(
  ctx: CommandExecutionContext,
  payload: Readonly<Record<string, unknown>>,
): CommandResult {
  const { config } = loadWorkspaceConfig(ctx.workspaceDir, ctx.configPath, {
    promoteStaleVerifiers: Boolean(
      ctx.promoteStaleVerifiers || payload.promoteStaleVerifiers,
    ),
  });
  const prNumber = Number(payload.prNumber ?? 0);
  const explicitTargets = toStringArray(payload.targets);
  const explicitHead =
    typeof payload.explicitHeadSha === "string" &&
    payload.explicitHeadSha.trim() !== "";
  const isManual =
    payload.manualDispatch === true ||
    explicitTargets.length > 0 ||
    explicitHead;
  const explicitTrigger =
    payload.trigger === "pre-review" ||
    payload.trigger === "post-merge-count" ||
    payload.trigger === "post-merge-interval"
      ? payload.trigger
      : undefined;
  const trigger: SimplifyTrigger =
    explicitTrigger ??
    (prNumber > 0 ? "pre-review" : config.simplification.trigger);
  const rawCadence = config.simplification.cadence;
  const policyCadence = explicitTrigger
    ? {
        kind:
          explicitTrigger === "post-merge-interval"
            ? ("interval-hours" as const)
            : ("merge-count" as const),
        threshold:
          explicitTrigger === "post-merge-interval"
            ? config.simplification.intervalHours
            : config.simplification.everyMerges,
      }
    : trigger === "post-merge-interval" && rawCadence.kind === "merge-count"
      ? {
          kind: "interval-hours" as const,
          threshold: config.simplification.intervalHours,
        }
      : rawCadence;
  const cadence = evaluateSimplifyCadence({
    policy: {
      cadence: policyCadence,
      trigger,
      everyMerges: config.simplification.everyMerges,
      intervalHours: config.simplification.intervalHours,
    },
    mergesSinceLastRun: Number(payload.mergesSinceLastRun ?? 0),
    commitsSinceLastRun: Number(payload.commitsSinceLastRun ?? 0),
    hoursSinceLastRun: Number(payload.hoursSinceLastRun ?? 0),
    ...(typeof payload.hasPriorRun === "boolean"
      ? { hasPriorRun: payload.hasPriorRun }
      : {}),
    preReviewRequested: prNumber > 0 || isManual,
  });
  const changedFiles = toStringArray(payload.changedFiles);
  const candidates = (
    explicitTargets.length > 0 ? explicitTargets : changedFiles
  ).map((p, idx) => ({
    path: p,
    lineDelta: 10,
    complexityScore: Math.max(1, 100 - idx),
  }));
  const maxFiles =
    typeof payload.maxFiles === "number" && payload.maxFiles > 0
      ? Math.trunc(payload.maxFiles)
      : 40;
  const plan = selectSimplifyTargets(candidates, maxFiles);
  const stageEnabled = config.stages["code-simplification"]?.enabled ?? true;
  const shouldRun =
    stageEnabled &&
    !payload.hasOpenSimplifyPr &&
    (isManual || cadence.due) &&
    plan.targetPaths.length > 0;
  return {
    outputs: {
      "result-json": JSON.stringify({ cadence, plan, shouldRun }),
      "simplify-should-run": String(shouldRun),
      "simplify-pre-review": String(trigger === "pre-review"),
      "simplify-trigger": trigger,
      "simplify-reason":
        plan.targetPaths.length === 0
          ? "No changed or target files found in simplification scope"
          : payload.hasOpenSimplifyPr === true
            ? "An open chore/simplify-batch pull request already exists"
            : cadence.reason,
    },
    summaryMarkdown: "",
  };
}

function evaluateSimplifyOutput(
  payload: Readonly<Record<string, unknown>>,
): CommandResult {
  const rawOutputFile =
    typeof payload.structuredOutputFile === "string"
      ? payload.structuredOutputFile.trim()
      : "";
  let rawOutput: unknown = payload.rawOutput;
  if (
    rawOutput === undefined &&
    rawOutputFile !== "" &&
    existsSync(rawOutputFile)
  ) {
    rawOutput = JSON.parse(readFileSync(rawOutputFile, "utf8")) as unknown;
  }
  const evaluated = evaluateSimplifyResult({
    rawOutput,
    hasPatchArtifact: Boolean(payload.hasPatchArtifact),
    ...(typeof payload.headSha === "string" && payload.headSha !== ""
      ? { headSha: payload.headSha }
      : {}),
    ...(typeof payload.prNumber === "number" && payload.prNumber > 0
      ? { prNumber: payload.prNumber }
      : {}),
    ...(typeof payload.baseBranch === "string" && payload.baseBranch !== ""
      ? { baseBranch: payload.baseBranch }
      : {}),
    ...(Array.isArray(payload.targets)
      ? { targets: toStringArray(payload.targets) }
      : {}),
  });
  if (
    typeof payload.prBodyFile === "string" &&
    payload.prBodyFile.trim() !== "" &&
    evaluated.prBody !== ""
  ) {
    mkdirSync(path.dirname(payload.prBodyFile), { recursive: true });
    writeFileSync(payload.prBodyFile, evaluated.prBody, "utf8");
  }
  if (
    typeof payload.stickyCommentFile === "string" &&
    payload.stickyCommentFile.trim() !== ""
  ) {
    mkdirSync(path.dirname(payload.stickyCommentFile), { recursive: true });
    writeFileSync(payload.stickyCommentFile, evaluated.stickyComment, "utf8");
  }
  return {
    outputs: {
      "result-json": JSON.stringify(evaluated),
      outcome: evaluated.status,
      "simplify-should-publish": String(evaluated.shouldPublishPatch),
      "files-simplified-count": String(evaluated.filesSimplifiedCount),
      "pr-body": evaluated.prBody,
      "comment-body": evaluated.stickyComment,
    },
    summaryMarkdown: evaluated.summaryMarkdown,
  };
}

function handleSimplifyCode(ctx: CommandExecutionContext): CommandResult {
  const payload = readOptionalPayload(ctx.payloadFile, ctx.payload);
  const mode = String(payload.mode ?? "").trim();
  const hasOutput =
    payload.rawOutput !== undefined ||
    (typeof payload.structuredOutputFile === "string" &&
      payload.structuredOutputFile.trim() !== "");
  if (mode === "evaluate-result" || (mode === "" && hasOutput)) {
    return evaluateSimplifyOutput(payload);
  }
  return planSimplifyExecution(ctx, payload);
}

export const SIMPLIFY_COMMANDS: readonly [
  string,
  (ctx: CommandExecutionContext) => CommandResult,
][] = [["simplify-code", handleSimplifyCode]];
