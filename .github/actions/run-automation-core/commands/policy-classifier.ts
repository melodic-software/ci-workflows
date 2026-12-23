/**
 * Thin CLI command handlers for `policy-cascade`, `merge-risk-classifier`, and
 * `red-main-recovery` inside `run-automation-core`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  attributeRedMainCulprit,
  buildPolicyDiscoveryPlan,
  buildSemanticClassifierContext,
  decideRedMainRecovery,
  evaluateBreakGlassEligibility,
  evaluateScopeDeltaCarryForward,
  evaluateSemanticClassifierGate,
  mergePolicyCascade,
  type PolicyDocumentInput,
  planSignedRevert,
  resolveRedMainRecoveryConfig,
  scoreMergeRisk,
  shouldRunSemanticClassifier,
} from "#automation-core";
import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { loadWorkspaceConfig, readPayload } from "./shared.ts";

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item ?? "").trim()).filter(Boolean);
}

function readOptionalDoc(
  rootDir: string,
  relPath: string,
): PolicyDocumentInput | null {
  if (!rootDir || !relPath) return null;
  const resolved = path.resolve(rootDir, relPath);
  const rootPrefix = `${path.resolve(rootDir)}${path.sep}`;
  if (!resolved.startsWith(rootPrefix) || !existsSync(resolved)) {
    return null;
  }
  const content = readFileSync(resolved, "utf8");
  return content.trim() === "" ? null : { path: relPath, content };
}

function handleResolvePolicyCascade(
  ctx: CommandExecutionContext,
): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const { config } = loadWorkspaceConfig(ctx);
  const changedFiles = toStringArray(payload.changedFiles);
  const plan = buildPolicyDiscoveryPlan({
    changedFiles,
    config: config.policyCascade,
  });

  const baseRoot =
    typeof payload.baseRootDir === "string" && payload.baseRootDir.trim() !== ""
      ? payload.baseRootDir.trim()
      : ctx.workspaceDir;
  const standardsDir =
    typeof payload.standardsDir === "string" ? payload.standardsDir.trim() : "";

  const orgDefaults =
    (payload.orgDefaults as PolicyDocumentInput | null | undefined) ??
    readOptionalDoc(standardsDir, plan.orgDefaultsPath);
  const repoPolicy =
    (payload.repoPolicy as PolicyDocumentInput | null | undefined) ??
    readOptionalDoc(baseRoot, plan.repoPolicyPath);
  const fallbackThreatModel =
    (payload.fallbackThreatModel as PolicyDocumentInput | null | undefined) ??
    readOptionalDoc(baseRoot, plan.fallbackThreatModelPath);
  const nestedPolicies: PolicyDocumentInput[] = Array.isArray(
    payload.nestedPolicies,
  )
    ? (payload.nestedPolicies as PolicyDocumentInput[])
    : plan.nestedCandidatePaths
        .map((candidate) => readOptionalDoc(baseRoot, candidate))
        .filter((doc): doc is PolicyDocumentInput => doc !== null);

  const rawHealth = String(payload.baseBranchHealth ?? "")
    .trim()
    .toLowerCase();
  const baseBranchHealth =
    rawHealth === "green" || rawHealth === "red" ? rawHealth : "unknown";
  const breakGlass = evaluateBreakGlassEligibility({
    labels: toStringArray(payload.labels),
    headRef: String(payload.headRef ?? ""),
    baseBranchHealth,
    policySelfEdit: plan.selfEdit.policySelfEdit,
    trustedBreakGlassLabels: config.policyCascade?.breakGlassLabels,
    authorIsTrusted:
      typeof payload.authorIsTrusted === "boolean"
        ? payload.authorIsTrusted
        : true,
  });

  const merged = mergePolicyCascade({
    orgDefaults,
    repoPolicy,
    fallbackThreatModel,
    nestedPolicies,
    touchedDirectories: plan.touchedDirectories,
    selfEdit: plan.selfEdit,
    breakGlass,
  });

  for (const rawDir of toStringArray(payload.targetDirs)) {
    mkdirSync(rawDir, { recursive: true });
    writeFileSync(
      path.join(rawDir, "policy-context.md"),
      merged.markdown,
      "utf8",
    );
  }

  return {
    outputs: {
      "result-json": JSON.stringify(merged),
      "policy-self-edit": String(merged.policySelfEdit),
      "break-glass-eligible": String(merged.breakGlassEligible),
      "used-fallback-threat-model": String(merged.usedFallbackThreatModel),
      "policy-digest-input": merged.policyDigestInput,
    },
    summaryMarkdown: "",
  };
}

function loadOptionalClassifierOutput(
  payload: Record<string, unknown>,
): unknown {
  if (payload.rawOutput !== undefined) {
    return payload.rawOutput;
  }
  if (
    typeof payload.outputFile !== "string" ||
    payload.outputFile.trim() === "" ||
    !existsSync(payload.outputFile)
  ) {
    return undefined;
  }
  try {
    return JSON.parse(readFileSync(payload.outputFile, "utf8"));
  } catch {
    return null;
  }
}

function resolveClassifierMode(raw: unknown): "off" | "advisory" | "enforcing" {
  const text = String(raw ?? "advisory").trim();
  return text === "off" || text === "enforcing" ? text : "advisory";
}

function evaluateOptionalCarryForward(params: {
  readonly payload: Record<string, unknown>;
  readonly mode: "off" | "advisory" | "enforcing";
  readonly headSha: string;
  readonly policySelfEdit: boolean;
  readonly allowCarryForward: boolean;
  readonly rawOutput: unknown;
}) {
  const {
    payload,
    mode,
    headSha,
    policySelfEdit,
    allowCarryForward,
    rawOutput,
  } = params;
  if (
    typeof payload.priorApprovalSha !== "string" ||
    payload.priorApprovalSha.trim() === ""
  ) {
    return undefined;
  }
  return evaluateScopeDeltaCarryForward({
    mode,
    allowScopeDeltaCarryForward: allowCarryForward,
    priorApprovalSha: payload.priorApprovalSha,
    currentHeadSha: headSha,
    priorMergeBase: String(payload.priorMergeBase ?? ""),
    currentMergeBase: String(payload.currentMergeBase ?? ""),
    policySelfEdit,
    classifierVerdict:
      rawOutput && typeof rawOutput === "object"
        ? (rawOutput as Parameters<
            typeof evaluateScopeDeltaCarryForward
          >[0]["classifierVerdict"])
        : null,
  });
}

function handleEvaluateSemanticClassifier(
  ctx: CommandExecutionContext,
): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const { config } = loadWorkspaceConfig(ctx);
  const stageCfg =
    config.stages["merge-risk"]?.semanticClassifier ??
    config.execution.stages["merge-risk"]?.semanticClassifier;
  const mode = resolveClassifierMode(payload.mode ?? stageCfg?.mode);
  const rawOutput = loadOptionalClassifierOutput(payload);
  const headSha = String(payload.headSha ?? "").trim();
  const policySelfEdit = Boolean(payload.policySelfEdit);
  const outcome = evaluateSemanticClassifierGate({
    mode,
    expectedHeadSha: headSha,
    rawOutput,
    confidenceThreshold:
      typeof payload.confidenceThreshold === "number"
        ? payload.confidenceThreshold
        : stageCfg?.confidenceThreshold,
    policySelfEdit,
    breakGlassEligible: Boolean(payload.breakGlassEligible),
  });
  const carryForward = evaluateOptionalCarryForward({
    payload,
    mode,
    headSha,
    policySelfEdit,
    allowCarryForward: stageCfg?.allowScopeDeltaCarryForward ?? true,
    rawOutput,
  });

  return {
    outputs: {
      "result-json": JSON.stringify({
        outcome,
        ...(carryForward ? { carryForward } : {}),
      }),
      "semantic-classifier-status": outcome.status,
      "human-review-required": String(outcome.humanReviewRequired),
      "semantic-axis": outcome.axis,
      "scope-delta-changed": String(outcome.scopeDeltaChanged),
    },
    summaryMarkdown: "",
  };
}

function handlePlanSemanticClassifier(
  ctx: CommandExecutionContext,
): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const { config } = loadWorkspaceConfig(ctx);
  const scCfg =
    config.stages["merge-risk"]?.semanticClassifier ??
    config.execution.stages["merge-risk"]?.semanticClassifier;
  const files = Array.isArray(payload.files)
    ? (payload.files as Parameters<typeof scoreMergeRisk>[0]["files"])
    : [];
  const assessment = scoreMergeRisk({ files });
  const decision = shouldRunSemanticClassifier({
    config: scCfg,
    deterministicAssessment: assessment,
    policySelfEdit: Boolean(payload.policySelfEdit),
    isDependabotAutoSkip: Boolean(payload.isDependabotAutoSkip),
    allAiDisabled: Boolean(payload.allAiDisabled),
  });
  const contextPayload = buildSemanticClassifierContext({
    headSha: String(payload.headSha ?? ""),
    baseRef: String(payload.baseRef ?? "main"),
    prNumber: Number(payload.prNumber ?? 0),
    prTitle: String(payload.prTitle ?? ""),
    deterministicAssessment: assessment,
    files: files.map((f) => ({ ...f, status: "modified" })),
    policySelfEdit: Boolean(payload.policySelfEdit),
    policySelfEditPaths: toStringArray(payload.policySelfEditPaths),
    breakGlassEligible: Boolean(payload.breakGlassEligible),
    breakGlassReason: String(payload.breakGlassReason ?? ""),
    priorApprovalSha: String(payload.priorApprovalSha ?? ""),
  });
  if (
    typeof payload.contextOutFile === "string" &&
    payload.contextOutFile.trim() !== ""
  ) {
    mkdirSync(path.dirname(payload.contextOutFile), { recursive: true });
    writeFileSync(
      payload.contextOutFile,
      JSON.stringify(contextPayload, null, 2),
      "utf8",
    );
  }
  return {
    outputs: {
      "result-json": JSON.stringify({ decision, context: contextPayload }),
      "run-semantic-classifier": String(decision.run),
      "semantic-classifier-mode": decision.effectiveMode,
    },
    summaryMarkdown: "",
  };
}

function handleEvaluateRedMainRecovery(
  ctx: CommandExecutionContext,
): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const config = resolveRedMainRecoveryConfig(
    payload.config as Parameters<typeof resolveRedMainRecoveryConfig>[0],
  );
  const attribution = attributeRedMainCulprit({
    baseGreenSha: String(payload.baseGreenSha ?? ""),
    range: toStringArray(payload.range),
    statusesBySha:
      (payload.statusesBySha as Parameters<
        typeof attributeRedMainCulprit
      >[0]["statusesBySha"]) ?? {},
  });
  if (!attribution.culpritSha || !payload.culprit) {
    return {
      outputs: {
        "result-json": JSON.stringify({
          attribution,
          decision: null,
          plan: null,
        }),
        "should-revert": "false",
        "culprit-sha": attribution.culpritSha ?? "",
        decision: "none",
      },
      summaryMarkdown: "",
    };
  }
  const culprit = payload.culprit as Parameters<
    typeof decideRedMainRecovery
  >[0]["culprit"];
  const decision = decideRedMainRecovery({
    culprit,
    trustedEnqueuers: toStringArray(payload.trustedEnqueuers),
    config,
    nowIso: String(payload.nowIso ?? new Date().toISOString()),
    revertsInLast24h: Number(payload.revertsInLast24h ?? 0),
    alreadyDecided: Boolean(payload.alreadyDecided),
    platformFaultReason: payload.platformFaultReason
      ? String(payload.platformFaultReason)
      : undefined,
    revertAppliesCleanly:
      typeof payload.revertAppliesCleanly === "boolean"
        ? payload.revertAppliesCleanly
        : null,
    canPushRevert: Boolean(payload.canPushRevert),
  });
  const shouldRevert = decision.decision === "auto-revert" && !config.dryRun;
  const plan =
    decision.decision === "auto-revert"
      ? planSignedRevert({
          culprit,
          failingRunUrl: String(payload.failingRunUrl ?? ""),
          failingChecks: toStringArray(payload.failingChecks),
          baseBranch: String(payload.baseBranch ?? "main"),
        })
      : null;

  return {
    outputs: {
      "result-json": JSON.stringify({ attribution, decision, plan }),
      "should-revert": String(shouldRevert),
      "culprit-sha": attribution.culpritSha,
      decision: decision.decision,
      "revert-branch": plan?.branchName ?? "",
      "revert-title": plan?.prTitle ?? "",
    },
    summaryMarkdown: "",
  };
}

export const POLICY_CLASSIFIER_COMMANDS: readonly [
  string,
  (ctx: CommandExecutionContext) => CommandResult,
][] = [
  ["resolve-policy-cascade", handleResolvePolicyCascade],
  ["plan-semantic-classifier", handlePlanSemanticClassifier],
  ["evaluate-semantic-classifier", handleEvaluateSemanticClassifier],
  ["evaluate-red-main-recovery", handleEvaluateRedMainRecovery],
];
