/**
 * Zero-trust artifact-backed prior review state loader, policy digest calculator,
 * and follow-up delta/findings stager for `_resolve-pr-context.yml`.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import {
  BASE_BRANCH_REVIEW_EVENTS,
  evaluateSecurityCarryForward,
  isDependabotCarryForwardDisallowed,
  isReviewCoverageComplete,
  verifyOwnerReleaseReceipt,
} from "#automation-core";
import { isAgentInstructionPath } from "#automation-core/code-hosting";
import { DEFAULT_STAGE_INCREMENTAL_CONFIG, stagedPromptPath } from "#automation-core/config";

import { asksOwner, heldReviewRefusal } from "../actions/_review-verdict/pass-file.mjs";
import { readTrustedList } from "../actions/check-trusted-trigger/trusted-actors.mjs";
import { GLOSSARY_OUTPUT_NAME } from "../actions/collect-review-standards/collect.mjs";
import { DEFAULT_OUTPUT_NAME as REVIEW_CRITERIA_FILE_NAME } from "../actions/collect-review-standards/compose.mjs";
import { prepareCodeReview, resolveOriginDelta } from "./automation-pr-review-deltas.mjs";
import { loadStateOfAncestorReview, SHA_RE } from "./automation-pr-review-runs.mjs";
import { readOwnerReleaseEvidence } from "./collect-owner-release.mjs";
import { buildGitEnv } from "./git-auth-env.mjs";
import { hasCleanBaseHistory, hasReviewWorkflowOfBase } from "./review-base-trust.mjs";
import {
  collectReviewContractPaths,
  computeReviewContractDigest,
} from "./review-contract-digest.mjs";
import { readStagedTruncationFlags } from "./stage-policy-input.mjs";
import {
  INCREMENTAL_PLAN_FILE,
  OWNER_THREAT_MODEL_FILE_NAME,
  POLICY_CONTEXT_FILE_NAME,
} from "./stage-pr-policy.mjs";
import { runsSecurityReview, stageSelected } from "./stage-security-coverage.mjs";

export { extractReviewStateFromZipBuffer } from "./automation-pr-review-archive.mjs";
export {
  collectReviewContractPaths,
  computeReviewContractDigest,
  hasCleanBaseHistory,
  hasReviewWorkflowOfBase,
};

const isReadFromHead = (file) => file === "automation.json" || isAgentInstructionPath(file);

const MAX_TREE_BYTES = 256 * 1024 * 1024;
const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const CODE_SCHEMA_PATH = path.join(
  REPO_ROOT,
  "packages/automation-core/src/capabilities/pull-request-review/code-review.schema.json",
);
const SEC_SCHEMA_PATH = path.join(
  REPO_ROOT,
  "packages/automation-core/src/capabilities/pull-request-review/security-review.schema.json",
);

function readFileOrEmpty(filePath) {
  return filePath && fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
}

function buildEffectiveStageConfig(rawStageConfig, incrementalConfig, env) {
  const base = parseJsonObject(rawStageConfig, {});
  const overrides = {};
  if (env.OVERRIDE_PROVIDER) overrides.provider = String(env.OVERRIDE_PROVIDER);
  if (env.OVERRIDE_HARNESS) overrides.harness = String(env.OVERRIDE_HARNESS);
  if (env.OVERRIDE_MODEL) overrides.model = String(env.OVERRIDE_MODEL);
  if (env.OVERRIDE_EFFORT) overrides.effort = String(env.OVERRIDE_EFFORT);
  return { ...base, ...overrides, incremental: incrementalConfig };
}

export function computeReviewPolicyDigest(params) {
  const hash = createHash("sha256");
  const canonical = JSON.stringify({
    codeStageConfig: params.codeStageConfig ?? {},
    securityStageConfig: params.securityStageConfig ?? {},
    codePrompt: params.codePrompt ?? "",
    securityPrompt: params.securityPrompt ?? "",
    codeSchema: params.codeSchema ?? "",
    securitySchema: params.securitySchema ?? "",
    ownerThreatModel: params.ownerThreatModel ?? "",
    policyContext: params.policyContext ?? "",
    reviewCriteria: params.reviewCriteria ?? "",
    glossary: params.glossary ?? "",
    headCriteria: params.headCriteria ?? "",
    reviewContractDigest: params.reviewContractDigest ?? "",
    mergeBase: params.mergeBase ?? "",
  });
  hash.update(canonical, "utf8");
  return hash.digest("hex");
}

function parseJsonObject(raw, fallback) {
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function buildFilteredMatrix(rawMatrix, codePlan) {
  const fullMatrix = parseJsonObject(rawMatrix, { partition: [] });
  const list = Array.isArray(fullMatrix.partition) ? fullMatrix.partition : [];
  if (!codePlan.enabled) return list;
  const activeIdSet = new Set(codePlan.activePartitionIds);
  return list.filter((entry) => activeIdSet.has(String(entry.partition_id || "")));
}

function writeStagedIncrementalPlan(params) {
  if (!params.contextDir || !fs.existsSync(params.contextDir)) return;
  const { codePlan, secDecision, priorState } = params;
  const stagedPlan = {
    releasable: params.releasable,
    round: codePlan.round,
    policyDigest: params.policyDigest,
    baseSha: params.baseSha,
    mergeBase: params.mergeBase,
    mergeBaseTree: params.mergeBaseTree,
    originSecurityReviewedSha: secDecision.carryForward
      ? secDecision.originSha
      : priorState?.origin_security_reviewed_sha || "",
    ...(codePlan.allPartitionsCached
      ? {
          codeCarriedForward: {
            originSha: codePlan.priorHeadSha,
            provenance: codePlan.carriedForwardProvenance,
          },
        }
      : {}),
    ...(secDecision.carryForward
      ? {
          securityCarriedForward: {
            originSha: secDecision.originSha,
            provenance: secDecision.provenance,
          },
        }
      : {}),
    cachedCodePartitionIds: codePlan.cachedPartitionIds,
    cachedCodeProvenance: codePlan.enabled ? codePlan.priorHeadSha : "",
    partitionContentHashes: params.partitionContentHashes,
  };
  fs.writeFileSync(
    path.join(params.contextDir, INCREMENTAL_PLAN_FILE),
    JSON.stringify(stagedPlan, null, 2),
    "utf8",
  );
}

function readHeadCriteria(cwd, gitEnv, headSha) {
  if (!SHA_RE.test(headSha)) return null;
  const tree = spawnSync("git", ["ls-tree", "-r", "-z", headSha], {
    cwd,
    env: gitEnv,
    encoding: "utf8",
    maxBuffer: MAX_TREE_BYTES,
  });
  if (tree.status !== 0) return null;
  const entries = tree.stdout.split("\0");
  return entries.filter((entry) => isReadFromHead(entry.slice(entry.indexOf("\t") + 1))).join("\0");
}

function readMergeBaseTree(cwd, env, sha) {
  if (!SHA_RE.test(sha)) return;
  const tree = spawnSync("git", ["rev-parse", "--verify", `${sha}^{tree}`], {
    cwd,
    env,
    encoding: "utf8",
  });
  const oid = tree.stdout?.trim();
  return tree.status === 0 && SHA_RE.test(oid) ? oid : undefined;
}

function readIncrementalInputs({ env, context, cwd, gitEnv }) {
  const codeIncremental = {
    ...DEFAULT_STAGE_INCREMENTAL_CONFIG,
    ...parseJsonObject(env.CODE_INCREMENTAL_CONFIG, {}),
  };
  const secIncremental = {
    ...DEFAULT_STAGE_INCREMENTAL_CONFIG,
    ...parseJsonObject(env.SEC_INCREMENTAL_CONFIG, {}),
  };
  const codeStageConfig = buildEffectiveStageConfig(env.CODE_STAGE_CONFIG, codeIncremental, env);
  const securityStageConfig = buildEffectiveStageConfig(env.SEC_STAGE_CONFIG, secIncremental, env);
  const contextDir = String(env.CONTEXT_DIR || "");
  const readStagedFile = (name) => readFileOrEmpty(contextDir ? path.join(contextDir, name) : "");
  const readStagedPrompt = (stage) =>
    fs.readFileSync(path.join(contextDir, path.basename(stagedPromptPath(stage))), "utf8");
  const mergeBase = String(env.MERGE_BASE || "").trim();
  const headSha = String(env.HEAD_SHA || "").trim();
  const headCriteria = readHeadCriteria(cwd, gitEnv, headSha);
  const policyDigest = computeReviewPolicyDigest({
    codeStageConfig,
    securityStageConfig,
    codePrompt: readStagedPrompt("code-review"),
    securityPrompt: readStagedPrompt("security-review"),
    codeSchema: readFileOrEmpty(CODE_SCHEMA_PATH),
    securitySchema: readFileOrEmpty(SEC_SCHEMA_PATH),
    ownerThreatModel: readStagedFile(OWNER_THREAT_MODEL_FILE_NAME),
    policyContext: readStagedFile(POLICY_CONTEXT_FILE_NAME),
    reviewCriteria: readStagedFile(REVIEW_CRITERIA_FILE_NAME),
    glossary: readStagedFile(GLOSSARY_OUTPUT_NAME),
    headCriteria,
    reviewContractDigest: computeReviewContractDigest(REPO_ROOT),
    mergeBase,
  });
  const summary = parseJsonObject(readStagedFile("partition-summary.json"), {
    tier: 1,
    partitions: [],
  });
  const summaryPartitions = Array.isArray(summary.partitions) ? summary.partitions : [];
  const partitionContentHashes = Object.fromEntries(
    summaryPartitions
      .filter((p) => p?.partitionId && p?.contentHash)
      .map((p) => [String(p.partitionId), String(p.contentHash)]),
  );
  return {
    repository: `${context.repo.owner}/${context.repo.repo}`,
    eventName: String(env.EVENT_NAME || context.eventName || ""),
    prNumber: Number(env.PR_NUMBER || "0"),
    headSha,
    headCriteriaRead: headCriteria !== null,
    baseSha: String(env.BASE_SHA || "").trim(),
    baseRef: String(env.BASE_REF || "").trim(),
    mergeBase,
    mergeBaseTree: readMergeBaseTree(cwd, gitEnv, mergeBase),
    contextDir,
    truncation: readStagedTruncationFlags(contextDir),
    codeIncremental,
    secIncremental,
    securityStageEnabled: !(
      typeof securityStageConfig.enabled === "boolean" && !securityStageConfig.enabled
    ),
    policyDigest,
    tier: Number(summary.tier || 1),
    summaryPartitions,
    coverageComplete: isReviewCoverageComplete({
      coverageMode: summary.coverage_mode,
      unseenFiles: summary.unseen_files,
    }),
    unseenFiles: Array.isArray(summary.unseen_files) ? summary.unseen_files : [],
    partitionContentHashes,
  };
}

function emitIncrementalOutputs(core, env, policyDigest, codePlan, secDecision) {
  core.setOutput("policy-digest", policyDigest);
  core.setOutput("review-round", String(codePlan.round));
  core.setOutput(
    "code-partition-matrix",
    JSON.stringify({ partition: buildFilteredMatrix(env.PARTITION_MATRIX, codePlan) }),
  );
  core.setOutput("code-carried-forward", String(codePlan.allPartitionsCached));
  core.setOutput("code-carried-forward-provenance", codePlan.carriedForwardProvenance);
  core.setOutput("security-carried-forward", String(secDecision.carryForward));
  core.setOutput("security-carried-forward-provenance", secDecision.provenance);
  core.setOutput(
    "origin-security-reviewed-sha",
    secDecision.carryForward ? secDecision.originSha : "",
  );
}

function mayBuildOnPriorReview({ inputs, dependabotTier, core, env }) {
  if (inputs.truncation.filesTruncated || inputs.truncation.commitsTruncated) {
    core.info?.("The staged file or commit list is truncated or unreadable; running a full review");
    return false;
  }
  return (
    inputs.eventName !== BASE_BRANCH_REVIEW_EVENTS.DISPATCH &&
    inputs.headCriteriaRead &&
    !isDependabotCarryForwardDisallowed(dependabotTier) &&
    (stageSelected(env) || inputs.codeIncremental.enabled || inputs.secIncremental.enabled)
  );
}

async function stageReleasedReview({ github, context, core, env, inputs, priorState }) {
  if (!stageSelected(env) || !github?.rest?.issues?.listComments) return false;
  const refuse = (reason) => {
    core.info?.(`The held review is not reused: ${reason}. Running a new review.`);
    return false;
  };
  if (!inputs.coverageComplete)
    return refuse("not every changed file could be shown to a reviewer");
  const evidence = await readOwnerReleaseEvidence({ github, context, env }).catch((err) => {
    core.info?.(`Could not verify the owner release. Running a new review. ${err.message}`);
    return null;
  });
  const partitionIds = inputs.summaryPartitions.map((part) => part.partitionId);
  const refusal = heldReviewRefusal(priorState, evidence?.held, { ...inputs, partitionIds });
  if (refusal) return refuse(refusal);
  const { contextDir, headSha, policyDigest, baseSha, mergeBase, mergeBaseTree } = inputs;
  const release = verifyOwnerReleaseReceipt({
    ...evidence,
    expectedHeadSha: headSha,
    trustedOwnerIds: [...readTrustedList(env, (message) => core.warning?.(message)).humans],
  });
  if (!release.valid) return refuse(release.reason);
  fs.writeFileSync(
    path.join(contextDir, INCREMENTAL_PLAN_FILE),
    JSON.stringify({ policyDigest, baseSha, mergeBase, mergeBaseTree, heldReview: priorState }),
  );
  core.setOutput("policy-digest", policyDigest);
  return true;
}

const mayCarryForward = (held, { mergeBase, policyDigest }) =>
  !asksOwner(held.code_review.verdict, held.security_review.verdict) &&
  held.merge_base === mergeBase &&
  held.policy_digest === policyDigest;

/** Resolve incremental review state, security carry-forward, and code partition cache plan. */
export async function resolveIncrementalReviewState({ github, context, core, env = process.env }) {
  const cwd = env.GITHUB_WORKSPACE || process.cwd();
  const gitEnv = buildGitEnv(env);
  const inputs = readIncrementalInputs({ env, context, cwd, gitEnv });
  const dependabotTier = String(env.DEPENDABOT_TIER || "not-dependabot");
  const { filesTruncated, commitsTruncated } = inputs.truncation;
  const { state, releasable } = mayBuildOnPriorReview({ inputs, dependabotTier, core, env })
    ? await loadStateOfAncestorReview({ github, context, core, env, inputs, cwd, gitEnv })
    : { state: null, releasable: false };
  let priorState = state;

  if (priorState?.held && !priorState.released && priorState.head_sha === inputs.headSha) {
    if (await stageReleasedReview({ github, context, core, env, inputs, priorState })) return;
    if (!mayCarryForward(priorState, inputs)) priorState = null;
  }

  const { originIsAncestor, deltaFiles } = resolveOriginDelta(
    cwd,
    gitEnv,
    priorState,
    inputs.headSha,
  );
  const secDecision = evaluateSecurityCarryForward({
    incremental: inputs.secIncremental,
    eventName: inputs.eventName,
    dependabotTier,
    priorState,
    originIsAncestor,
    currentMergeRiskTier: String(env.MERGE_RISK_TIER || "medium"),
    deltaFiles,
    filesTruncated,
    commitsTruncated,
  });
  const codeReview = {
    incremental: inputs.codeIncremental,
    dependabotTier,
    securityReviewWillRun: runsSecurityReview({
      selected: stageSelected(env, "security-review"),
      enabled: inputs.securityStageEnabled,
      skipped: String(env.SEC_REVIEW_SKIP_REASON || "").trim() !== "",
      claudeDisabled: env.SEC_CLAUDE_DISABLED === "true",
    }),
    partitions: inputs.summaryPartitions.map((p) => ({
      id: String(p.id || ""),
      partitionId: String(p.partitionId || ""),
      contentHash: String(p.contentHash || ""),
      files: Array.isArray(p.requiredFilesReviewed) ? p.requiredFilesReviewed.map(String) : [],
    })),
  };
  const codePlan = prepareCodeReview({
    codeReview,
    priorState,
    inputs,
    cwd,
    gitEnv,
    partitionsDir: String(env.PARTITIONS_OUT_DIR || ""),
    core,
  });

  writeStagedIncrementalPlan({ ...inputs, codePlan, secDecision, priorState, releasable });
  emitIncrementalOutputs(core, env, inputs.policyDigest, codePlan, secDecision);
}
