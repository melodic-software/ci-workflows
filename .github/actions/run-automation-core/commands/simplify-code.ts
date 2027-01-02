import {
  evaluateSimplifyCadence,
  evaluateSimplifyResult,
  type SimplifyCadenceInput,
  type SimplifyTrigger,
  selectSimplifyTargets,
} from "#automation-core";
import { readTextNames } from "#automation-core/text-rules";

import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import {
  readRawLaneOutput,
  wantsResultEvaluation,
  writeLaneDocuments,
} from "./patch-lane-output.ts";
import { nonBlankString } from "./payload.ts";
import { loadWorkspaceConfig, readOptionalPayload } from "./shared.ts";
import { toStringArray } from "./work-wip-normalize.ts";

function resolveSimplifyCadence(
  simplification: SimplifyCadenceInput["policy"],
  payload: Readonly<Record<string, unknown>>,
) {
  const prNumber = Number(payload.prNumber ?? 0);
  const explicitTargets = toStringArray(payload.targets);
  const explicitHead = nonBlankString(payload.explicitHeadSha) !== undefined;
  const isManual = payload.manualDispatch === true || explicitTargets.length > 0 || explicitHead;
  const explicitTrigger =
    payload.trigger === "pre-review" ||
    payload.trigger === "post-merge-count" ||
    payload.trigger === "post-merge-interval"
      ? payload.trigger
      : undefined;
  const trigger: SimplifyTrigger =
    explicitTrigger ?? (prNumber > 0 ? "pre-review" : simplification.trigger);
  const { cadence: configuredCadence, everyMerges, intervalHours } = simplification;
  let policyCadence = configuredCadence;
  if (
    trigger === "post-merge-interval" &&
    (explicitTrigger || configuredCadence.kind === "merge-count")
  ) {
    policyCadence = { kind: "interval-hours", threshold: intervalHours };
  } else if (explicitTrigger) {
    policyCadence = { kind: "merge-count", threshold: everyMerges };
  }
  const cadence = evaluateSimplifyCadence({
    policy: { cadence: policyCadence, trigger, everyMerges, intervalHours },
    mergesSinceLastRun: Number(payload.mergesSinceLastRun ?? 0),
    commitsSinceLastRun: Number(payload.commitsSinceLastRun ?? 0),
    hoursSinceLastRun: Number(payload.hoursSinceLastRun ?? 0),
    ...(typeof payload.hasPriorRun === "boolean" ? { hasPriorRun: payload.hasPriorRun } : {}),
    preReviewRequested: prNumber > 0 || isManual,
  });
  return { trigger, cadence, isManual, explicitTargets };
}

function planSimplifyExecution(
  ctx: CommandExecutionContext,
  payload: Readonly<Record<string, unknown>>,
): CommandResult {
  const { config } = loadWorkspaceConfig(ctx);
  const stageEnabled = config.stages["code-simplification"]?.enabled ?? true;
  const { trigger, cadence, isManual, explicitTargets } = resolveSimplifyCadence(
    config.simplification,
    payload,
  );
  const changedFiles = toStringArray(payload.changedFiles);
  const candidates = (explicitTargets.length > 0 ? explicitTargets : changedFiles).map(
    (p, idx) => ({ path: p, lineDelta: 10, complexityScore: Math.max(1, 100 - idx) }),
  );
  const maxFiles =
    typeof payload.maxFiles === "number" && payload.maxFiles > 0
      ? Math.trunc(payload.maxFiles)
      : 40;
  const plan = selectSimplifyTargets(candidates, maxFiles);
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
      "simplify-reason": stageEnabled
        ? plan.targetPaths.length === 0
          ? "No changed or target files found in simplification scope"
          : payload.hasOpenSimplifyPr === true
            ? "An open chore/simplify-batch pull request already exists"
            : cadence.reason
        : "Stage code-simplification disabled in configuration",
    },
    summaryMarkdown: "",
  };
}

function evaluateSimplifyOutput(payload: Readonly<Record<string, unknown>>): CommandResult {
  const evaluated = evaluateSimplifyResult({
    textRules: readTextNames(process.env.STANDARDS_DIR),
    rawOutput: readRawLaneOutput(payload),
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
    ...(Array.isArray(payload.targets) ? { targets: toStringArray(payload.targets) } : {}),
  });
  writeLaneDocuments(payload, evaluated);
  return {
    outputs: {
      "result-json": JSON.stringify(evaluated),
      outcome: evaluated.status,
      "simplify-should-publish": String(evaluated.shouldPublishPatch),
      "pr-body": evaluated.prBody,
      "comment-body": evaluated.stickyComment,
    },
    summaryMarkdown: evaluated.summaryMarkdown,
  };
}

function handleSimplifyCode(ctx: CommandExecutionContext): CommandResult {
  const payload = readOptionalPayload(ctx.payloadFile, ctx.payload);
  if (wantsResultEvaluation(payload)) {
    return evaluateSimplifyOutput(payload);
  }
  return planSimplifyExecution(ctx, payload);
}

export const SIMPLIFY_COMMANDS: readonly [
  string,
  (ctx: CommandExecutionContext) => CommandResult,
][] = [["simplify-code", handleSimplifyCode]];
