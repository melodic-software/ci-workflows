import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  buildSemanticClassifierContext,
  resolveModeForChange,
} from "#automation-core/capabilities/merge-risk-classifier";
import {
  buildPolicyDiscoveryPlan,
  evaluateBreakGlassEligibility,
  mergePolicyCascade,
} from "#automation-core/capabilities/policy-cascade";
import { scoreMergeRisk } from "#automation-core/capabilities/pull-request-review";
import { resolveSemanticClassifierMode, stagedPromptPath } from "#automation-core/config";

import {
  DEFAULT_AUTOMATION_FILE,
  DEFAULT_SOURCE_CONTROL_FILE,
  evaluateStandardsOptIn,
} from "../actions/_shared/standards-opt-in.mjs";
import { readConfinedRegularFile } from "../actions/collect-review-standards/collect.mjs";
import {
  createGitRunner,
  readRegularFile,
  resolveDefaultBranchTip,
  SHA_PATTERN,
} from "./stage-default-branch.mjs";
import { stagePolicyInputFile } from "./stage-policy-input.mjs";
import {
  parseRawChangedFiles,
  readJson,
  readJsonIfPresent,
  tempPath,
} from "./stage-pr-diff-files.mjs";
import {
  collectPolicyTargetDirs,
  computeBaseReviewFlags,
  stageSelected,
} from "./stage-security-coverage.mjs";

export const INCREMENTAL_PLAN_FILE = "incremental-plan.json";
export const OWNER_THREAT_MODEL_FILE_NAME = "owner-threat-model.md";
export const POLICY_CONTEXT_FILE_NAME = "policy-context.md";
const OWNER_THREAT_MODEL_PATH = "docs/review/owner-threat-model.md";
const OWNER_THREAT_MODEL_FALLBACK = "No owner threat model is defined on the base branch.\n";
const STANDARDS_CHECKOUT_SCRIPT = fileURLToPath(
  new URL("../actions/download-standards/checkout.sh", import.meta.url),
);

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
  return { path: filePath, content: blob.buffer.toString("utf8"), sha: blob.sha };
}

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
  const content = readConfinedRegularFile({ rootDir: checkout, relativePath: defaultsPath });
  if (!content?.trim()) {
    throw new Error(
      `melodic-software/standards at ${path.basename(checkout)} has no text in ${defaultsPath}, and every review applies it first. Fix: restore ${defaultsPath} on main in melodic-software/standards, then re-run this job. Not a fix: placeholder text in that file, or removing this repository's use of standards.`,
    );
  }
  return { path: defaultsPath, content };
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

export function handleOwnerThreatModel(env) {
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
    fs.writeFileSync(path.join(dir, OWNER_THREAT_MODEL_FILE_NAME), content);
    fs.writeFileSync(path.join(dir, POLICY_CONTEXT_FILE_NAME), mergedPolicy.markdown, "utf8");
  }
  stageClassifierContextFile(env, plan, breakGlass);
  stagePolicyInputFile(env);
  return `policy-self-edit=${String(mergedPolicy.policySelfEdit)}\n`;
}

export function handleDependabotTierPayload(env) {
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

function extractCallerWorkflowPath(workflowRef) {
  const match = /^[^/\s]+\/[^/\s]+\/([^@\s]+)@/u.exec(String(workflowRef || "").trim());
  return match ? match[1] : "";
}

function editsPolicy(rawFile) {
  const changedFiles = parseRawChangedFiles(rawFile, {
    includeRenameSource: true,
    requireFile: Boolean(rawFile),
  });
  return buildPolicyDiscoveryPlan({ changedFiles }).selfEdit.policySelfEdit;
}

function buildSemanticClassifierPlan(env, policySelfEdit, workflowModifiedSkip, isAutoTier) {
  const cfg = env.CLASSIFIER_STAGE_CONFIG ? JSON.parse(env.CLASSIFIER_STAGE_CONFIG) : {};
  const mode = resolveModeForChange(resolveSemanticClassifierMode(cfg.mode), policySelfEdit);
  const run =
    !workflowModifiedSkip &&
    env.ALL_AI_DISABLED !== "true" &&
    (policySelfEdit || (Boolean(cfg.enabled) && mode !== "off" && !isAutoTier)) &&
    stageSelected(env, "merge-risk-classifier");
  return {
    run,
    json: JSON.stringify({
      run,
      mode,
      policySelfEdit,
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

function applyStageOverrides(
  flags,
  { workflowModifiedSkip, callerWorkflowPath, isAutoTier, isReviewTier },
) {
  if (workflowModifiedSkip) {
    flags.runCode = false;
    flags.runSec = false;
    flags.runSpec = false;
    flags.runTriage = false;
    flags.runAutoMerge = false;
    process.stdout.write(
      `::warning::PR modifies caller workflow ${callerWorkflowPath}; skipping automated review stages on pull_request because the OIDC token broker rejects workflow-modified PR runs. Re-run via workflow_dispatch on the default branch if needed.\n`,
    );
    return;
  }
  if (isAutoTier) {
    flags.runTriage = false;
    flags.runSpec = false;
    flags.specSkip = true;
    flags.secSkip = false;
    flags.secSkipReason = "";
    return;
  }
  if (isReviewTier) {
    flags.runSpec = false;
    flags.specSkip = true;
  }
}

function eventMayMerge(eventName, dependabotTier) {
  if (eventName === "workflow_dispatch") return true;
  const isDependabotUpdate = !["", "not-dependabot"].includes(dependabotTier || "");
  return eventName === "workflow_run" && !isDependabotUpdate;
}

export function handlePrPlanStages(env) {
  const workflowRef = env.WORKFLOW_REF || env.GITHUB_WORKFLOW_REF;
  const eventName = env.EVENT_NAME || env.GITHUB_EVENT_NAME;
  const rawFile = tempPath(env, "RAW_FILE", "pr-raw.tsv");
  const callerWorkflowPath = extractCallerWorkflowPath(workflowRef);
  const workflowModifiedSkip =
    Boolean(env.BROKER_URL && env.BROKER_AUDIENCE) &&
    eventName === "pull_request" &&
    Boolean(callerWorkflowPath) &&
    parseRawChangedFiles(rawFile, { includeRenameSource: true }).includes(callerWorkflowPath);
  const isAutoTier =
    env.DEPENDABOT_TIER === "auto" || env.DEPENDABOT_TIER === "auto-merge-candidate";
  const isReviewTier =
    env.DEPENDABOT_TIER === "review" ||
    env.DEPENDABOT_TIER === "review-required" ||
    env.DEPENDABOT_TIER === "manual-review";

  const flags = computeBaseReviewFlags(env, isAutoTier);
  applyStageOverrides(flags, {
    workflowModifiedSkip,
    callerWorkflowPath,
    isAutoTier,
    isReviewTier,
  });

  const policySelfEdit = editsPolicy(rawFile);
  if (!eventMayMerge(eventName, env.DEPENDABOT_TIER)) flags.runAutoMerge = false;

  const plan = readJsonIfPresent(
    path.join(tempPath(env, "CONTEXT_DIR", "pr-context"), INCREMENTAL_PLAN_FILE),
    {},
  );
  const replayReview = plan.heldReview;
  if (replayReview) {
    Object.assign(flags, { runCode: false, runSec: false, runSpec: false, runTriage: false });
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
  const classifier = replayReview
    ? { run: false, json: JSON.stringify({ run: false, replay: true }) }
    : buildSemanticClassifierPlan(env, policySelfEdit, workflowModifiedSkip, isAutoTier);
  return [
    `run-code-review=${String(flags.runCode)}`,
    `run-security-review=${String(flags.runSec)}`,
    `run-spec-verify=${String(flags.runSpec)}`,
    `spec-verify-skip=${String(flags.specSkip)}`,
    `security-review-skip=${String(flags.secSkip)}`,
    `security-review-skip-reason=${flags.secSkipReason}`,
    `run-bugbot-triage=${String(flags.runTriage)}`,
    `run-auto-merge=${String(flags.runAutoMerge)}`,
    `merge-enabled=${String(env.MERGE_EN === "true" && !policySelfEdit)}`,
    `workflow-modified-skip=${String(workflowModifiedSkip)}`,
    `run-semantic-classifier=${String(classifier.run)}`,
    `semantic-classifier-json=${classifier.json}`,
    "",
  ].join("\n");
}
