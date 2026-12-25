import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { buildSemanticClassifierContext } from "../../packages/automation-core/src/capabilities/merge-risk-classifier/index.ts";
import {
  buildPolicyDiscoveryPlan,
  evaluateBreakGlassEligibility,
  mergePolicyCascade,
} from "../../packages/automation-core/src/capabilities/policy-cascade/index.ts";
import { scoreMergeRisk } from "../../packages/automation-core/src/capabilities/pull-request-review/merge-risk.ts";
import { stagedPromptPath } from "../../packages/automation-core/src/shared/configuration/prompt-files.ts";
import { sanitizeJudgeProvenance } from "../../packages/automation-core/src/shared/presentation/sticky-comment.ts";
import {
  DEFAULT_AUTOMATION_FILE,
  DEFAULT_SOURCE_CONTROL_FILE,
  evaluateStandardsOptIn,
} from "../actions/_shared/standards-opt-in.mjs";
import { readConfinedRegularFile } from "../actions/collect-review-standards/collect.mjs";
import {
  listPartitions,
  loadPrVerdictArtifacts,
  readPartitionSummary,
} from "../actions/run-automation-core/commands/pr-verdict-artifacts.ts";
import {
  buildPolicyReasonLines,
  formatFindingLine,
  headingForOutcome,
  inlineText,
  reviewerBadge,
} from "../actions/run-automation-core/commands/pr-verdict-report.ts";
import { hasTwoPaths, rawStatus, splitCombinedDiff } from "./pr-git.mjs";
import {
  createGitRunner,
  readRegularFile,
  resolveDefaultBranchTip,
  SHA_PATTERN,
} from "./stage-default-branch.mjs";
import { stagePolicyInputFile } from "./stage-policy-input.mjs";
import { handleReviewPrompts } from "./stage-review-prompts.mjs";
import {
  collectPolicyTargetDirs,
  computeBaseReviewFlags,
  handleSecurityCoverage,
  stageSelected,
} from "./stage-security-coverage.mjs";

const QUOTA_CLASSES = new Set(["rate-limit", "credit-stop", "limit-stop"]);
const OWNER_THREAT_MODEL_PATH = "docs/review/owner-threat-model.md";
const OWNER_THREAT_MODEL_FALLBACK = "No owner threat model is defined on the base branch.\n";
const STANDARDS_CHECKOUT_SCRIPT = fileURLToPath(
  new URL("../actions/download-standards/checkout.sh", import.meta.url),
);

const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const readJsonIfPresent = (file, fallback) =>
  file && fs.existsSync(file) ? readJson(file) : fallback;

/**
 * Resolve the PR base SHA from `META_FILE` API metadata and the event values,
 * returning it only when both agree, the base is the default branch, and the
 * SHA is well formed and not the head commit. Empty string otherwise.
 */
export function resolveTrustedPrBaseSha(env) {
  if (!env.META_FILE) return "";
  const meta = readJson(env.META_FILE);
  const apiRef = String(meta.baseRef || "");
  const apiSha = String(meta.baseSha || "");
  const eventRef = env.EVENT_BASE_REF || "";
  const eventSha = env.EVENT_BASE_SHA || "";
  const ref = eventRef || apiRef;
  const sha = eventSha || apiSha;
  const trusted =
    (!eventRef || eventRef === apiRef) &&
    (!eventSha || eventSha === apiSha) &&
    Boolean(env.DEFAULT_BRANCH) &&
    ref === env.DEFAULT_BRANCH &&
    SHA_PATTERN.test(sha) &&
    sha !== env.HEAD_SHA;
  return trusted ? sha : "";
}

function readBaseBranchBlob(git, tip, filePath) {
  const { sha, buffer } = readRegularFile(git, tip, filePath);
  return buffer ? { sha, buffer } : null;
}

function ensureBaseAncestorOfTip(git, branch, baseSha, tip) {
  if (tip === baseSha || git("merge-base", "--is-ancestor", baseSha, tip).status === 0) {
    return true;
  }
  const tracking = `refs/remotes/origin/${branch}`;
  git(
    "fetch",
    "--quiet",
    "--no-tags",
    "--filter=blob:none",
    "--deepen=50",
    "origin",
    `+refs/heads/${branch}:${tracking}`,
  );
  return git("merge-base", "--is-ancestor", baseSha, tip).status === 0;
}

function blobToPolicyDoc(blob, filePath) {
  if (!blob) return null;
  return {
    path: filePath,
    content: blob.buffer.toString("utf8"),
    sha: blob.sha,
  };
}

/**
 * Read the owner threat model and hierarchical review policy documents from the
 * default branch's current tip, only when the resolved PR base is trusted and an
 * ancestor of that tip, and only for regular (100644) blobs.
 */
function readDefaultBranchPolicyBundle(env, changedFiles) {
  const baseSha = resolveTrustedPrBaseSha(env);
  const branch = env.DEFAULT_BRANCH || "";
  if (!baseSha) {
    return null;
  }
  const git = createGitRunner(env);
  const tip = resolveDefaultBranchTip(git, branch, env.OWNER_THREAT_MODEL_PREFETCHED === "true");
  if (!tip || !ensureBaseAncestorOfTip(git, branch, baseSha, tip)) {
    return null;
  }
  const plan = buildPolicyDiscoveryPlan({ changedFiles });
  const threatBlob = readBaseBranchBlob(git, tip, OWNER_THREAT_MODEL_PATH);
  const repoPolicyBlob = readBaseBranchBlob(git, tip, plan.repoPolicyPath);
  const nestedPolicies = plan.nestedCandidatePaths
    .map((candidate) => blobToPolicyDoc(readBaseBranchBlob(git, tip, candidate), candidate))
    .filter(Boolean);
  return {
    plan,
    threatModelBuffer: threatBlob ? threatBlob.buffer : null,
    repoPolicy: blobToPolicyDoc(repoPolicyBlob, plan.repoPolicyPath),
    fallbackThreatModel: blobToPolicyDoc(threatBlob, OWNER_THREAT_MODEL_PATH),
    nestedPolicies,
  };
}

function readOrganizationDefaults(env, defaultsPath) {
  const { optedIn } = evaluateStandardsOptIn({
    repository: env.GITHUB_REPOSITORY,
    automationJsonText: env.GITHUB_WORKSPACE
      ? readConfinedRegularFile({
          rootDir: env.GITHUB_WORKSPACE,
          relativePath: DEFAULT_AUTOMATION_FILE,
        })
      : null,
    yamlText: env.GITHUB_WORKSPACE
      ? readConfinedRegularFile({
          rootDir: env.GITHUB_WORKSPACE,
          relativePath: DEFAULT_SOURCE_CONTROL_FILE,
        })
      : null,
  });
  if (!optedIn) return null;
  const checkout = execFileSync("bash", [STANDARDS_CHECKOUT_SCRIPT], {
    env: { ...process.env, ...env },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
  const content = readConfinedRegularFile({
    rootDir: checkout,
    relativePath: defaultsPath,
  });
  if (!content?.trim()) {
    throw new Error(
      `melodic-software/standards at ${path.basename(checkout)} has no text in ${defaultsPath}, and every review applies it first. Fix: restore ${defaultsPath} on main in melodic-software/standards, then re-run this job. Not a fix: placeholder text in that file, or removing this repository's use of standards.`,
    );
  }
  return { path: defaultsPath, content };
}

/** A finding count, or null when the reduced result has no usable one. */
function knownCount(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function parseStageLegs(raw) {
  return String(raw || "")
    .split(";")
    .filter(Boolean)
    .map((row) => {
      const [leg, result, failureClass, laneClass, handoff] = row.split(",");
      return {
        leg,
        result,
        failureClass,
        laneClass,
        handoff: handoff === "true",
      };
    });
}

/** Whether the partitions of a split review that have no verdict all stopped at a limit. */
function splitReviewStopped(verdicts, failureClasses) {
  const missing = Object.keys(verdicts).filter((id) => verdicts[id] === null);
  return missing.length > 0 && missing.every((id) => QUOTA_CLASSES.has(failureClasses[id]));
}

/** The leg rows of a split review describe only one of its partitions. */
function needsCodexFallback({
  run,
  providerDisabled,
  reviewDisabled,
  legs,
  verdicts,
  failureClasses,
  contextOk,
  blocked,
}) {
  if (!contextOk || !run || blocked || reviewDisabled) return false;
  if (!providerDisabled && Object.keys(verdicts).length > 1) {
    return splitReviewStopped(verdicts, failureClasses);
  }
  const ran = legs.filter((l) => l.result && l.result !== "skipped");
  const last = ran[ran.length - 1];
  return Boolean(
    providerDisabled ||
      (last &&
        last.result === "failure" &&
        (QUOTA_CLASSES.has(last.failureClass) || QUOTA_CLASSES.has(last.laneClass))),
  );
}

function extractCallerWorkflowPath(workflowRef) {
  const match = /^[^/\s]+\/[^/\s]+\/([^@\s]+)@/u.exec(String(workflowRef || "").trim());
  return match ? match[1] : "";
}

function consumeNulEntry(tokens, index, includeRenameSource) {
  const status = rawStatus(tokens[index]);
  const firstPath = tokens[index + 1] || "";
  if (!hasTwoPaths(status)) {
    return { paths: firstPath ? [firstPath] : [], skip: 1 };
  }
  const newPath = tokens[index + 2] || "";
  const paths = [];
  if (includeRenameSource && status.startsWith("R") && firstPath) {
    paths.push(firstPath);
  }
  if (newPath) paths.push(newPath);
  return { paths, skip: 2 };
}

function parseNulChangedFiles(rawText, includeRenameSource) {
  const changedFiles = [];
  const tokens = rawText.split("\0");
  for (let i = 0; i < tokens.length; i += 1) {
    if (!tokens[i]?.startsWith(":")) continue;
    const { paths, skip } = consumeNulEntry(tokens, i, includeRenameSource);
    changedFiles.push(...paths);
    i += skip;
  }
  return changedFiles;
}

function parseLineChangedFiles(rawText, includeRenameSource) {
  const changedFiles = [];
  for (const line of rawText.split(/\r?\n/u).filter(Boolean)) {
    const parts = line.split("\t");
    const status = rawStatus(parts[0]);
    if (includeRenameSource && status.startsWith("R") && parts.length >= 3 && parts[1]) {
      changedFiles.push(parts[1]);
    }
    const lastPath = parts[parts.length - 1] || "";
    if (lastPath) changedFiles.push(lastPath);
  }
  return changedFiles;
}

function parseRawChangedFiles(rawFile, { includeRenameSource = false, requireFile = false } = {}) {
  if (!rawFile) return [];
  if (!fs.existsSync(rawFile)) {
    if (requireFile) {
      throw new Error(
        `Missing PR raw diff file at ${rawFile}; cannot evaluate review policy self-edit fail-closed.`,
      );
    }
    return [];
  }
  const rawText = fs.readFileSync(rawFile, "utf8");
  return rawText.includes("\0")
    ? parseNulChangedFiles(rawText, includeRenameSource)
    : parseLineChangedFiles(rawText, includeRenameSource);
}

function copyDirRecursive(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dst = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(src, dst);
    } else if (entry.isFile()) {
      fs.copyFileSync(src, dst);
    }
  }
}

function routeSplitArtifactDir(entryName, entryDir, targets) {
  if (targets.contextArtifact && entryName === targets.contextArtifact) {
    if (targets.contextDir) copyDirRecursive(entryDir, targets.contextDir);
    return;
  }
  if (entryName.startsWith("automation-structured-output-")) {
    if (targets.outputsDir) copyDirRecursive(entryDir, targets.outputsDir);
    return;
  }
  if (entryName.startsWith("automation-otel-") && targets.otelDir) {
    copyDirRecursive(entryDir, path.join(targets.otelDir, entryName));
  }
}

function routeSplitArtifactFile(entryName, entryPath, targets) {
  if (entryName.startsWith("automation-structured-output-") && targets.outputsDir) {
    fs.mkdirSync(targets.outputsDir, { recursive: true });
    fs.copyFileSync(entryPath, path.join(targets.outputsDir, entryName));
  }
}

function hydrateSplitArtifactDirs(env) {
  const artifactsDir = String(env.ARTIFACTS_DIR || "").trim();
  if (!artifactsDir || !fs.existsSync(artifactsDir)) return;
  const targets = {
    contextArtifact: String(env.CONTEXT_ARTIFACT || "").trim(),
    contextDir: env.SUMMARY_FILE ? path.dirname(env.SUMMARY_FILE) : "",
    outputsDir: env.OUTPUTS_DIR || "",
    otelDir: env.OTEL_DIR || "",
  };
  for (const entry of fs.readdirSync(artifactsDir, { withFileTypes: true })) {
    const entryPath = path.join(artifactsDir, entry.name);
    if (entry.isDirectory()) {
      routeSplitArtifactDir(entry.name, entryPath, targets);
    } else if (entry.isFile()) {
      routeSplitArtifactFile(entry.name, entryPath, targets);
    }
  }
}

function splitCombinedDiffFile(combinedFile, rawFile, numstatFile) {
  if (!combinedFile || !fs.existsSync(combinedFile)) return;
  const { raw, numstat } = splitCombinedDiff(fs.readFileSync(combinedFile));
  fs.writeFileSync(rawFile, raw);
  fs.writeFileSync(numstatFile, numstat);
}

const usesSkipPaths = ({ authorKind }) => authorKind === "not-dependabot";

function handleDiffSelectPaths(env) {
  splitCombinedDiffFile(env.COMBINED_DIFF_FILE, env.RAW_FILE, env.NUMSTAT_FILE);
  fs.writeFileSync(
    env.SELECT_PAYLOAD,
    JSON.stringify({
      rawFile: env.RAW_FILE,
      numstatFile: env.NUMSTAT_FILE,
      pathsOutputFile: env.PATHS_FILE,
      usesSkipPaths: usesSkipPaths(readJson(env.META_FILE)),
    }),
    "utf8",
  );
  return "";
}

const tempPath = (env, key, fileName) =>
  env[key] || (env.RUNNER_TEMP ? path.join(env.RUNNER_TEMP, fileName) : "");

function handlePrPartitionPayload(env) {
  const metaFile = tempPath(env, "META_FILE", "pr-meta.json");
  const meta = readJson(metaFile);
  const fast = env.ALL_AI_DISABLED === "true";
  const prefixKey = env.PARTITIONS_ARTIFACT ? "partitionsArtifactName" : "partitionArtifactPrefix";
  const prefixVal = env.PARTITIONS_ARTIFACT || env.PARTITION_PREFIX;
  fs.writeFileSync(
    tempPath(env, "PARTITION_PAYLOAD", "partition-payload.json"),
    JSON.stringify({
      rawFile: tempPath(env, "RAW_FILE", "pr-raw.tsv"),
      numstatFile: tempPath(env, "NUMSTAT_FILE", "pr-numstat.tsv"),
      patchFile: fast ? "" : tempPath(env, "PATCH_FILE", "pr-full.patch"),
      requireFullPatches: !fast,
      usesSkipPaths: usesSkipPaths(meta),
      prNumber: meta.pullNumber,
      headSha: env.HEAD_SHA,
      baseRef: meta.baseRef,
      mergeBase: env.MERGE_BASE,
      title: meta.title,
      body: meta.body,
      linkedIssues: Array.isArray(meta.linkedIssues) ? meta.linkedIssues : [],
      commitsCount: meta.commitsCount,
      commitsTruncated: meta.commitsTruncated,
      contextArtifactName: env.CONTEXT_ARTIFACT,
      [prefixKey]: prefixVal,
      ...(fast
        ? {}
        : {
            contextOutDir: tempPath(env, "CONTEXT_DIR", "pr-context"),
            partitionsOutDir: tempPath(env, "PARTITIONS_OUT_DIR", "pr-partitions"),
          }),
      riskInputOutFile: tempPath(env, "RISK_FILE", "merge-risk-input.json"),
    }),
    "utf8",
  );
  return "";
}

function stageClassifierContextFile(env, plan, breakGlass) {
  const meta = readJsonIfPresent(env.META_FILE, {});
  const riskInput = readJsonIfPresent(env.RISK_FILE, {});
  const rawFiles = Array.isArray(riskInput.files) ? riskInput.files : [];
  const assessment = scoreMergeRisk({ files: rawFiles });
  const ctx = buildSemanticClassifierContext({
    headSha: String(env.HEAD_SHA || meta.headSha || ""),
    baseRef: String(meta.baseRef || env.DEFAULT_BRANCH || "main"),
    prNumber: Number(meta.pullNumber || 0),
    prTitle: String(meta.title || ""),
    deterministicAssessment: assessment,
    files: rawFiles.map((f) => ({ ...f, status: f.status || "modified" })),
    policySelfEdit: plan.selfEdit.policySelfEdit,
    policySelfEditPaths: plan.selfEdit.matchedPaths,
    breakGlassEligible: breakGlass.eligible,
    breakGlassReason: breakGlass.reason,
  });
  fs.writeFileSync(
    path.join(env.CONTEXT_DIR, "classifier-context.json"),
    JSON.stringify(ctx, null, 2),
    "utf8",
  );
}

function handleOwnerThreatModel(env) {
  const rawFile = tempPath(env, "RAW_FILE", "pr-raw.tsv");
  const changedFiles = parseRawChangedFiles(rawFile, {
    includeRenameSource: true,
    requireFile: Boolean(rawFile),
  });
  const bundle = readDefaultBranchPolicyBundle(env, changedFiles);
  const content = bundle?.threatModelBuffer ?? OWNER_THREAT_MODEL_FALLBACK;
  const plan = bundle?.plan ?? buildPolicyDiscoveryPlan({ changedFiles });
  const breakGlass = evaluateBreakGlassEligibility({
    labels: [],
    policySelfEdit: plan.selfEdit.policySelfEdit,
  });
  const mergedPolicy = mergePolicyCascade({
    orgDefaults: readOrganizationDefaults(env, plan.orgDefaultsPath),
    repoPolicy: bundle?.repoPolicy ?? null,
    fallbackThreatModel: bundle?.fallbackThreatModel ?? null,
    nestedPolicies: bundle?.nestedPolicies ?? [],
    touchedDirectories: plan.touchedDirectories,
    selfEdit: plan.selfEdit,
    breakGlass,
  });
  const dirs = collectPolicyTargetDirs(env.CONTEXT_DIR, env.PARTITIONS_OUT_DIR);
  for (const dir of dirs) {
    fs.writeFileSync(path.join(dir, "owner-threat-model.md"), content);
    fs.writeFileSync(path.join(dir, "policy-context.md"), mergedPolicy.markdown, "utf8");
  }
  stageClassifierContextFile(env, plan, breakGlass);
  stagePolicyInputFile(env);
  return `policy-self-edit=${String(mergedPolicy.policySelfEdit)}\n`;
}

function handleDependabotTierPayload(env) {
  const data = readJson(env.DEPENDABOT_FILE);
  data.rawFile = tempPath(env, "RAW_FILE", "pr-raw.tsv");
  const pf = env.STANDARDS_DIR
    ? path.join(env.STANDARDS_DIR, "components", "dependabot-policy", "policy.json")
    : "";
  if (env.STANDARDS_OPT_IN !== "true") {
    data.policyError =
      "automation.json (conventions.standardsRepository) / docs/conventions/source-control.yaml does not opt into melodic-software/standards";
  } else if (pf && fs.existsSync(pf)) {
    data.policyFile = pf;
  } else {
    data.policyError = "standards dependabot-policy/policy.json unavailable";
  }
  fs.writeFileSync(env.PAYLOAD_FILE, JSON.stringify(data), "utf8");
  return "";
}

function buildSemanticClassifierPlan(env, rawFile, workflowModifiedSkip, isAutoTier) {
  const changedFiles = parseRawChangedFiles(rawFile, {
    includeRenameSource: true,
    requireFile: Boolean(rawFile),
  });
  const policyPlan = buildPolicyDiscoveryPlan({ changedFiles });
  const cfg = env.CLASSIFIER_STAGE_CONFIG ? JSON.parse(env.CLASSIFIER_STAGE_CONFIG) : {};
  const mode = cfg.mode === "off" || cfg.mode === "enforcing" ? cfg.mode : "advisory";
  const run =
    !workflowModifiedSkip &&
    env.ALL_AI_DISABLED !== "true" &&
    Boolean(cfg.enabled) &&
    mode !== "off" &&
    (!isAutoTier || policyPlan.selfEdit.policySelfEdit) &&
    stageSelected(env, "merge-risk-classifier");
  return {
    run,
    json: JSON.stringify({
      run,
      mode,
      policySelfEdit: policyPlan.selfEdit.policySelfEdit,
      breakGlassEligible: false,
      ...(typeof cfg.confidenceThreshold === "number"
        ? { confidenceThreshold: cfg.confidenceThreshold }
        : {}),
      provider: cfg.provider || "claude",
      harness: cfg.harness || "claude-code",
      model: cfg.model || "",
      effort: cfg.effort || "medium",
      maxTurns: cfg.maxTurns || 12,
      prompt: stagedPromptPath("merge-risk-classifier"),
    }),
  };
}

function handlePrPlanStages(env) {
  const workflowRef = env.WORKFLOW_REF || env.GITHUB_WORKFLOW_REF;
  const eventName = env.EVENT_NAME || env.GITHUB_EVENT_NAME;
  const rawFile = tempPath(env, "RAW_FILE", "pr-raw.tsv");
  const callerWorkflowPath = extractCallerWorkflowPath(workflowRef);
  const workflowModifiedSkip =
    Boolean(env.BROKER_URL && env.BROKER_AUDIENCE) &&
    eventName === "pull_request" &&
    Boolean(callerWorkflowPath) &&
    parseRawChangedFiles(rawFile, {
      includeRenameSource: true,
    }).includes(callerWorkflowPath);
  const isAutoTier =
    env.DEPENDABOT_TIER === "auto" || env.DEPENDABOT_TIER === "auto-merge-candidate";
  const isReviewTier =
    env.DEPENDABOT_TIER === "review" ||
    env.DEPENDABOT_TIER === "review-required" ||
    env.DEPENDABOT_TIER === "manual-review";

  const flags = computeBaseReviewFlags(env, isAutoTier);
  if (workflowModifiedSkip) {
    flags.runCode = false;
    flags.runSec = false;
    flags.runSpec = false;
    flags.runTriage = false;
    flags.runAutoMerge = false;
    process.stdout.write(
      `::warning::PR modifies caller workflow ${callerWorkflowPath}; skipping automated review stages on pull_request because the OIDC token broker rejects workflow-modified PR runs. Re-run via workflow_dispatch on the default branch if needed.\n`,
    );
  } else if (isAutoTier) {
    flags.runTriage = false;
    flags.runSpec = false;
    flags.specSkip = true;
    flags.secSkip = false;
    flags.secSkipReason = "";
  } else if (isReviewTier) {
    flags.runSpec = false;
    flags.specSkip = true;
  }

  const enabledStages = [
    flags.runCode ? "code-review" : "",
    flags.runSec ? "security-review" : "",
    flags.runSpec ? "spec-verify" : "",
    flags.runTriage ? "bugbot-triage" : "",
  ].filter(Boolean);
  fs.writeFileSync(
    tempPath(env, "DAG_PAYLOAD", "stage-dag-payload.json"),
    JSON.stringify({ enabledStages }),
    "utf8",
  );
  const classifier = buildSemanticClassifierPlan(env, rawFile, workflowModifiedSkip, isAutoTier);
  return [
    `run-code-review=${String(flags.runCode)}`,
    `run-security-review=${String(flags.runSec)}`,
    `run-spec-verify=${String(flags.runSpec)}`,
    `spec-verify-skip=${String(flags.specSkip)}`,
    `security-review-skip=${String(flags.secSkip)}`,
    `security-review-skip-reason=${flags.secSkipReason}`,
    `run-bugbot-triage=${String(flags.runTriage)}`,
    `run-auto-merge=${String(flags.runAutoMerge)}`,
    `workflow-modified-skip=${String(workflowModifiedSkip)}`,
    `run-semantic-classifier=${String(classifier.run)}`,
    `semantic-classifier-json=${classifier.json}`,
    "",
  ].join("\n");
}

function buildOptionalReduceExtras(env) {
  if (!env.COMMENT_OUT && !env.ARTIFACT_OUT) return {};
  return {
    ...(env.COMMENT_OUT ? { commentOutFile: env.COMMENT_OUT } : {}),
    ...(env.ARTIFACT_OUT && env.GH_ARTIFACTS_DISABLED !== "true"
      ? { artifactOutFile: env.ARTIFACT_OUT }
      : {}),
    ...(env.GH_ARTIFACTS_DISABLED === "true" ? { artifactsDisabled: true } : {}),
    commentContext: {
      highRiskFiles: JSON.parse(env.HIGH_RISK_FILES || "[]"),
      overlapFindings: JSON.parse(env.OVERLAP_FINDINGS_JSON || "{}"),
      coverageMode: env.COVERAGE_MODE || "full",
      partitionCount: env.PARTITION_COUNT || "1",
      riskTier: env.RISK_TIER || "unknown",
      riskScore: env.RISK_SCORE || "0",
      dependabotTier: env.DEPENDABOT_TIER || "not-dependabot",
    },
  };
}

function resolveSpecResult(specResultsRaw) {
  const results = (specResultsRaw || "").split(",");
  if (results.includes("success")) return "success";
  return results.includes("failure") ? "failure" : "skipped";
}

function buildOptionalIncrementalFields(env) {
  const ownerRelease = readJsonIfPresent(env.OWNER_RELEASE_FILE, null);
  return {
    ...(env.INCREMENTAL_PLAN_FILE ? { incrementalPlanFile: env.INCREMENTAL_PLAN_FILE } : {}),
    ...(env.POLICY_INPUT_FILE ? { policyInputFile: env.POLICY_INPUT_FILE } : {}),
    ...(env.REVIEW_STATE_OUT_FILE ? { reviewStateOutFile: env.REVIEW_STATE_OUT_FILE } : {}),
    ...(env.SEMANTIC_CLASSIFIER_JSON
      ? { semanticClassifier: JSON.parse(env.SEMANTIC_CLASSIFIER_JSON) }
      : {}),
    ...(ownerRelease ? { ownerRelease } : {}),
  };
}

function parseJsonStringArray(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item) => typeof item === "string" && item.trim() !== "")
      : [];
  } catch {
    return [];
  }
}

function buildReducePayloadObject({
  env,
  sw,
  legs,
  summarySource,
  needCodeReview,
  needSecurityReview,
}) {
  return {
    repository: env.REPOSITORY,
    prNumber: Number(env.PR_NUMBER || "0"),
    headSha: env.HEAD_SHA,
    baseRef: env.BASE_REF || "",
    baseSha: env.BASE_SHA || "",
    mergeBase: env.MERGE_BASE || "",
    runId: Number(env.RUN_ID || "0"),
    mergeRiskTier: env.RISK_TIER || "medium",
    mergeRiskEscalated: env.RISK_ESC === "true",
    mergeRiskEscalationReasons: parseJsonStringArray(env.RISK_ESC_REASONS),
    policyDigest: env.POLICY_DIGEST || "",
    ctxResult: env.CTX_RESULT,
    stage: env.STAGE,
    runCodeReview: env.RUN_CODE === "true",
    runSecurityReview: env.RUN_SEC === "true",
    runSpecVerify: env.RUN_SPEC === "true",
    specEnabled: env.SPEC_ENABLED === "true",
    specSkip: env.SPEC_SKIP === "true",
    specMode: env.SPEC_MODE || "",
    specResult: resolveSpecResult(env.SPEC_RESULTS),
    securitySkipReason: env.SEC_SKIP_REASON || "",
    securitySensitive: env.SEC_SENSITIVE !== "false",
    dependabotTier: env.DEPENDABOT_TIER || "not-dependabot",
    dependabotCommitsVerified: env.DEPENDABOT_COMMITS_VERIFIED === "true",
    runAttempt: env.RUN_ATTEMPT,
    ...summarySource,
    ...buildOptionalIncrementalFields(env),
    ...buildOptionalReduceExtras(env),
    structuredOutputsDir: env.OUTPUTS_DIR,
    otelOutputsDir: env.OTEL_DIR,
    commentsFile: env.COMMENTS_FILE,
    codeClaudeDisabled: env.CODE_DISABLED === "true",
    securityClaudeDisabled: env.SEC_DISABLED === "true",
    codeLegOutcomes: legs.code,
    securityLegOutcomes: legs.sec,
    codexProviderDisabled: Boolean(sw.codexProviderDisabled),
    isSameRepo: env.IS_SAME_REPO === "true",
    degradation: {
      ...sw,
      isSameRepo: env.IS_SAME_REPO === "true",
      specLegOutcomes: legs.spec,
    },
    needCodeReview,
    needSecurityReview,
  };
}

function handlePrReducePayload(env) {
  hydrateSplitArtifactDirs(env);
  const sw = JSON.parse(env.SWITCH_FLAGS || "{}");
  const legs = {
    code: parseStageLegs(env.CODE_LEGS),
    sec: parseStageLegs(env.SEC_LEGS),
    spec: parseStageLegs(env.SPEC_LEGS),
  };
  const ctxOk = env.CTX_RESULT === "success";
  const blocked = Boolean(sw.codexProviderDisabled || sw.automationOff || sw.automationLanesOff);
  const summaryKey = env.PARTITION_SUMMARY_FILE_KEY || "partitionSummaryFile";
  const summarySource = {
    [summaryKey]: env.SUMMARY_FILE,
    ...(env.PARTITION_SUMMARY_JSON
      ? { partitionSummary: JSON.parse(env.PARTITION_SUMMARY_JSON) }
      : {}),
  };
  const artifacts = loadPrVerdictArtifacts({
    partitions: listPartitions(readPartitionSummary(summarySource)),
    outputsDir: env.OUTPUTS_DIR ?? "",
    otelDir: env.OTEL_DIR ?? "",
    runAttempt: env.RUN_ATTEMPT ?? "",
  });
  const needCodeReview = needsCodexFallback({
    run: env.RUN_CODE === "true",
    providerDisabled: Boolean(sw.codeProviderDisabled),
    reviewDisabled: Boolean(sw.codeReviewDisabled),
    legs: legs.code,
    verdicts: artifacts.codeVerdictsByPartition,
    failureClasses: artifacts.codePartitionFailureClasses,
    contextOk: ctxOk,
    blocked,
  });
  const needSecurityReview = needsCodexFallback({
    run: env.RUN_SEC === "true",
    providerDisabled: Boolean(sw.securityProviderDisabled),
    reviewDisabled: Boolean(sw.securityReviewDisabled),
    legs: legs.sec,
    verdicts: artifacts.securityVerdictsByPartition,
    failureClasses: artifacts.securityPartitionFailureClasses,
    contextOk: ctxOk,
    blocked,
  });
  const payload = buildReducePayloadObject({
    env,
    sw,
    legs,
    summarySource,
    needCodeReview,
    needSecurityReview,
  });
  fs.writeFileSync(env.REDUCE_PAYLOAD, JSON.stringify(payload), "utf8");
  return `needs-codex-fallback=${String(needCodeReview || needSecurityReview)}\n`;
}

function toArray(value) {
  return Array.isArray(value) ? value : [];
}

function normalizeOverlaps(raw) {
  if (Array.isArray(raw)) return raw;
  return Array.isArray(raw?.matches) ? raw.matches : [];
}

function buildVerdictDetailLines(r, highRiskFiles, overlaps) {
  const findingsSummary = toArray(r.findingsSummary);
  const omittedFindings =
    Number(r.codeFindingsCount ?? 0) +
    Number(r.securityFindingsCount ?? 0) -
    findingsSummary.length;
  return [
    ...buildPolicyReasonLines({
      ...r,
      failureReasons: toArray(r.failureReasons),
      holdReasons: toArray(r.holdReasons),
      degradedReasons: toArray(r.degradedReasons),
      advisoryReasons: toArray(r.advisoryReasons),
    }),
    ...highRiskFiles.map((filePath) => `- High-risk file: ${inlineText(filePath)}`),
    ...overlaps.map(
      (m) =>
        `- Overlap with PR #${String(m?.prNumber ?? "?")}: ${inlineText(toArray(m?.overlappingFiles).join(", "))}`,
    ),
    ...findingsSummary.map((finding) =>
      formatFindingLine({
        ...finding,
        severity: finding?.severity ?? "info",
        line: finding?.line ?? 0,
      }),
    ),
    ...(omittedFindings > 0 ? [`- (cut) ${omittedFindings} more finding(s) not shown.`] : []),
    ...(typeof r.riskDigestMarkdown === "string" && r.riskDigestMarkdown.trim() !== ""
      ? ["", ...r.riskDigestMarkdown.trim().split(/\r?\n/u)]
      : []),
  ];
}

function buildVerdictCommentPayloadObject(env, r, highRiskFiles, overlaps) {
  const partCount = env.PARTITION_COUNT || "1";
  const summaryParts = [
    `code=${String(r.codeVerdict || "fail")}${reviewerBadge(String(r.codeProvenance || ""))}`,
    `security=${String(r.securityVerdict || "fail")}${reviewerBadge(String(r.securityProvenance || ""))}`,
    `spec=${String(r.specStatus || "hold")}`,
    `risk=${env.RISK_TIER || "unknown"}(${env.RISK_SCORE || "0"})`,
    `partitions=${partCount}(${env.COVERAGE_MODE || "full"})`,
  ];
  const detailLines = buildVerdictDetailLines(r, highRiskFiles, overlaps);
  const judgeProvenance = sanitizeJudgeProvenance(r.judgeProvenance);
  return {
    heading: headingForOutcome(r),
    outcome: String(r.pipelineOutcome || "fail"),
    sha: env.HEAD_SHA || "",
    headSha: env.HEAD_SHA || "",
    summary: summaryParts.join(" | "),
    codeVerdict: String(r.codeVerdict || "fail"),
    codeProvenance: String(r.codeProvenance || ""),
    codeFindingsCount: knownCount(r.codeFindingsCount),
    securityVerdict: String(r.securityVerdict || "fail"),
    securityProvenance: String(r.securityProvenance || ""),
    securitySkipReason: String(r.securitySkipReason || ""),
    securityFindingsCount: knownCount(r.securityFindingsCount),
    specStatus: String(r.specStatus || "hold"),
    specProvenance: String(r.specProvenance || ""),
    verifyHold: Boolean(r.verifyHold),
    coverageMode: env.COVERAGE_MODE || "full",
    partitionCount: partCount,
    riskTier: env.RISK_TIER || "unknown",
    riskScore: env.RISK_SCORE || "0",
    dependabotTier: env.DEPENDABOT_TIER || "not-dependabot",
    failureReasons: toArray(r.failureReasons),
    holdReasons: toArray(r.holdReasons),
    degradedReasons: toArray(r.degradedReasons),
    advisoryReasons: toArray(r.advisoryReasons),
    highRiskFiles,
    overlapFindings: overlaps,
    findings: toArray(r.findingsSummary),
    ...(judgeProvenance === undefined ? {} : { judgeProvenance }),
    ...(detailLines.length > 0
      ? { detailsSummary: "Details", detailsBody: detailLines.join("\n") }
      : {}),
    outputFile: env.COMMENT_OUT,
  };
}

function handlePrVerdictCommentPayload(env) {
  const r = JSON.parse(env.REDUCED_JSON || "{}");
  const highRiskFiles = toArray(JSON.parse(env.HIGH_RISK_FILES || "[]"));
  const overlaps = normalizeOverlaps(JSON.parse(env.OVERLAP_FINDINGS_JSON || "{}"));
  const payload = buildVerdictCommentPayloadObject(env, r, highRiskFiles, overlaps);
  fs.writeFileSync(env.COMMENT_PAYLOAD, JSON.stringify(payload), "utf8");
  return "";
}

function handlePrOverlapPayload(env) {
  const meta = readJson(env.META_FILE);
  const openData = readJsonIfPresent(env.OVERLAP_OPEN_PRS_FILE, {});
  const changedFiles = parseRawChangedFiles(env.RAW_FILE);
  fs.writeFileSync(
    env.OVERLAP_PAYLOAD,
    JSON.stringify({
      prNumber: meta.pullNumber,
      changedFiles,
      openPullRequests: openData.openPullRequests || [],
    }),
    "utf8",
  );
  return "";
}

const PAYLOAD_HANDLERS = {
  "diff-meta-base-sha": (env) => {
    const meta = readJson(env.META_FILE);
    return String(meta.baseSha || "");
  },
  "diff-select-paths": handleDiffSelectPaths,
  "pr-partition-payload": handlePrPartitionPayload,
  "owner-threat-model": handleOwnerThreatModel,
  "review-prompts": handleReviewPrompts,
  "dependabot-tier-payload": handleDependabotTierPayload,
  "security-coverage": handleSecurityCoverage,
  "pr-plan-stages": handlePrPlanStages,
  "pr-reduce-payload": handlePrReducePayload,
  "pr-verdict-comment-payload": handlePrVerdictCommentPayload,
  "pr-overlap-payload": handlePrOverlapPayload,
};

export function runPrPayloadAction(kind, env = process.env) {
  const handler = PAYLOAD_HANDLERS[kind];
  return handler ? handler(env) : null;
}
