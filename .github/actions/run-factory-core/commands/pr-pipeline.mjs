/**
 * PR auto-merge eligibility and Dependabot policy subcommands for `run-factory-core`.
 */

import { existsSync, readFileSync } from "node:fs";

import {
  classifyDependabotPr,
  DEPENDABOT_USER_ID,
  DEPENDABOT_USER_LOGIN,
  evaluateAutoMergeEligibility,
  parseGitDiffRaw,
  renderStageStepSummary,
  WEB_FLOW_USER_ID,
} from "../../../../packages/factory-core/src/index.mjs";
import { loadWorkspaceConfig, readPayload } from "./shared.mjs";

/** @param {Record<string, any>} ctx */
function handleEvaluateAutoMerge(ctx) {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const decision = evaluateAutoMergeEligibility({
    mergeEnabled: Boolean(payload.mergeEnabled),
    pipelineOutcome: String(payload.pipelineOutcome ?? ""),
    verifyHold: Boolean(payload.verifyHold),
    headSha: String(payload.headSha ?? ""),
    ...(payload.pr !== undefined
      ? { pr: /** @type {any} */ (payload.pr) }
      : {}),
    ...(payload.pullRequest !== undefined
      ? { pullRequest: /** @type {any} */ (payload.pullRequest) }
      : {}),
  });
  const hasMutationStep =
    decision.shouldEnable ||
    decision.shouldDisable ||
    decision.shouldDequeue ||
    decision.shouldEnqueue ||
    decision.shouldMerge;
  return {
    outputs: {
      "result-json": JSON.stringify(decision),
      "auto-merge-status": decision.status,
      "should-enable": String(decision.shouldEnable),
      "should-disable": String(decision.shouldDisable),
      "should-dequeue": String(decision.shouldDequeue),
      "should-enqueue": String(decision.shouldEnqueue),
      "should-merge": String(decision.shouldMerge),
      "auto-merge-reason": decision.reason,
      "mutation-input-json": decision.mutation
        ? JSON.stringify(decision.mutation.variables)
        : "",
    },
    summaryMarkdown: hasMutationStep
      ? ""
      : renderStageStepSummary({
          stageId: "auto-merge",
          status: "skip",
          summary: `${decision.status}: ${decision.reason}`,
          metrics: {
            status: decision.status,
            unresolvedThreads: decision.unresolvedThreadCount,
            matchedHoldLabels: decision.matchedHoldLabels.join(",") || "none",
          },
        }),
  };
}

/** @param {Record<string, any>} ctx */
function handleClassifyDependabotTier(ctx) {
  const { workspaceDir, configPath } = ctx;
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const { config } = loadWorkspaceConfig(workspaceDir, configPath, {
    promoteStaleVerifiers: Boolean(
      ctx.promoteStaleVerifiers || payload.promoteStaleVerifiers,
    ),
  });
  let policy = payload.policy;
  let policyError =
    typeof payload.policyError === "string" ? payload.policyError : "";
  if (
    !policyError &&
    policy === undefined &&
    typeof payload.policyFile === "string" &&
    payload.policyFile !== ""
  ) {
    try {
      policy = JSON.parse(readFileSync(payload.policyFile, "utf8"));
    } catch (error) {
      policyError = error instanceof Error ? error.message : String(error);
    }
  }
  const rawOverrides =
    payload.overrides &&
    typeof payload.overrides === "object" &&
    !Array.isArray(payload.overrides)
      ? /** @type {Record<string, unknown>} */ (payload.overrides)
      : {};
  const mergedOverrides = {
    autoTierEnabled:
      typeof rawOverrides.autoTierEnabled === "boolean"
        ? rawOverrides.autoTierEnabled
        : config.dependabot.autoTierEnabled,
    reviewOnlyDependencies: [
      ...config.dependabot.reviewOnlyDependencies,
      ...(Array.isArray(rawOverrides.reviewOnlyDependencies)
        ? rawOverrides.reviewOnlyDependencies.filter(
            (v) => typeof v === "string" && v !== "",
          )
        : []),
    ],
    protectedPathPrefixes: [
      ...config.dependabot.protectedPathPrefixes,
      ...(Array.isArray(rawOverrides.protectedPathPrefixes)
        ? rawOverrides.protectedPathPrefixes.filter(
            (v) => typeof v === "string" && v !== "",
          )
        : []),
    ],
  };
  let files = Array.isArray(payload.files) ? payload.files : [];
  let filesTruncated = Boolean(payload.filesTruncated);
  if (
    files.length === 0 &&
    typeof payload.rawFile === "string" &&
    payload.rawFile !== "" &&
    existsSync(payload.rawFile)
  ) {
    const rawEntries = parseGitDiffRaw(readFileSync(payload.rawFile, "utf8"));
    files = rawEntries.map((entry) => ({
      filename: entry.path,
      previousFilename: entry.oldPath ?? "",
    }));
    filesTruncated = false;
  }
  const decision = classifyDependabotPr({
    repository: String(payload.repository ?? ""),
    pr: /** @type {any} */ (payload.pr ?? {}),
    commits: Array.isArray(payload.commits) ? payload.commits : [],
    commitsTruncated: Boolean(payload.commitsTruncated),
    files,
    filesTruncated,
    policy,
    ...(policyError ? { policyError } : {}),
    overrides: mergedOverrides,
    dependabotLogin:
      typeof payload.dependabotLogin === "string" && payload.dependabotLogin
        ? payload.dependabotLogin
        : DEPENDABOT_USER_LOGIN,
    expectedDependabotId:
      typeof payload.expectedDependabotId === "number"
        ? payload.expectedDependabotId
        : DEPENDABOT_USER_ID,
    expectedWebFlowId:
      typeof payload.expectedWebFlowId === "number"
        ? payload.expectedWebFlowId
        : WEB_FLOW_USER_ID,
  });
  return {
    outputs: {
      "result-json": JSON.stringify(decision),
      "dependabot-tier": decision.tier,
      "dependabot-skip-ai-review": String(decision.skipAiReview),
      "dependabot-reasons": decision.reasons.join(","),
    },
    summaryMarkdown: "",
  };
}

export const PR_PIPELINE_COMMANDS = [
  ["evaluate-auto-merge", handleEvaluateAutoMerge],
  ["classify-dependabot-tier", handleClassifyDependabotTier],
];
