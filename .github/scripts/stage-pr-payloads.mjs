import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { CODEX_FALLBACK_PROVENANCE } from "../../packages/automation-core/src/capabilities/pull-request-review/codex-fallback.ts";
import { sanitizeJudgeProvenance } from "../../packages/automation-core/src/shared/presentation/sticky-comment.ts";
import {
  listPartitions,
  loadPrVerdictArtifacts,
  readPartitionSummary,
} from "../actions/run-automation-core/commands/pr-verdict-artifacts.ts";
import {
  headingForOutcome,
  inlineText,
} from "../actions/run-automation-core/commands/pr-verdict-comment.ts";

const QUOTA_CLASSES = new Set(["rate-limit", "credit-stop", "limit-stop"]);
const SHA_PATTERN = /^[0-9a-f]{40}$/u;
const OWNER_THREAT_MODEL_PATH = "docs/review/owner-threat-model.md";
const OWNER_THREAT_MODEL_FALLBACK =
  "No owner threat model is defined on the base branch.\n";

/**
 * Resolve the PR base SHA from `META_FILE` API metadata and the event values,
 * returning it only when both agree, the base is the default branch, and the
 * SHA is well formed and not the head commit. Empty string otherwise.
 */
export function resolveTrustedPrBaseSha(env) {
  if (!env.META_FILE) return "";
  const meta = JSON.parse(fs.readFileSync(env.META_FILE, "utf8"));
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

function resolveDefaultBranchTip(git, text, branch, prefetched) {
  const tracking = `refs/remotes/origin/${branch}`;
  if (prefetched) {
    const existingTip = text(
      git("rev-parse", "--verify", `${tracking}^{commit}`),
    );
    if (SHA_PATTERN.test(existingTip)) {
      return existingTip;
    }
  }
  const fetched = git(
    "fetch",
    "--quiet",
    "--no-tags",
    "--depth=1",
    "--filter=blob:none",
    "origin",
    `+refs/heads/${branch}:${tracking}`,
  );
  if (fetched.status !== 0) {
    process.stderr.write(
      `Could not fetch ${branch}; staging the owner threat model fallback.\n`,
    );
    return "";
  }
  return text(git("rev-parse", "--verify", `${tracking}^{commit}`));
}

/**
 * Read the owner threat model from the default branch's current tip, only when
 * the resolved PR base is trusted and an ancestor of that tip, and only when the
 * tip's entry is a regular (non-executable, non-symlink) file. Null otherwise.
 */
function readDefaultBranchOwnerThreatModel(env) {
  const baseSha = resolveTrustedPrBaseSha(env);
  const branch = env.DEFAULT_BRANCH || "";
  if (!SHA_PATTERN.test(baseSha) || !branch) {
    return null;
  }
  const gitEnv = { ...process.env };
  if (env.GH_TOKEN && env.GITHUB_SERVER_URL) {
    const basic = Buffer.from(`x-access-token:${env.GH_TOKEN}`).toString(
      "base64",
    );
    process.stdout.write(`::add-mask::${basic}\n`);
    Object.assign(gitEnv, {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `http.${env.GITHUB_SERVER_URL}/.extraheader`,
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
    });
  }
  const git = (...args) =>
    spawnSync("git", args, {
      cwd: env.GITHUB_WORKSPACE || process.cwd(),
      env: gitEnv,
    });
  const text = (run) => (run.status === 0 ? run.stdout.toString().trim() : "");
  if (
    branch.startsWith("-") ||
    git("check-ref-format", `refs/heads/${branch}`).status !== 0
  ) {
    return null;
  }
  const tracking = `refs/remotes/origin/${branch}`;
  const tip = resolveDefaultBranchTip(
    git,
    text,
    branch,
    env.OWNER_THREAT_MODEL_PREFETCHED === "true",
  );
  if (!SHA_PATTERN.test(tip)) {
    return null;
  }
  if (
    tip !== baseSha &&
    git("merge-base", "--is-ancestor", baseSha, tip).status !== 0
  ) {
    git(
      "fetch",
      "--quiet",
      "--no-tags",
      "--filter=blob:none",
      "--deepen=50",
      "origin",
      `+refs/heads/${branch}:${tracking}`,
    );
    if (git("merge-base", "--is-ancestor", baseSha, tip).status !== 0) {
      return null;
    }
  }
  const entry = /^100644 blob ([0-9a-f]{40})\t/u.exec(
    text(git("ls-tree", tip, "--", OWNER_THREAT_MODEL_PATH)),
  );
  if (!entry) return null;
  const blob = git("cat-file", "blob", entry[1]);
  return blob.status === 0 ? blob.stdout : null;
}

const MAX_REASONS = 20;

/** A finding count, or null when the reduced result has no usable one. */
function knownCount(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function reasonLines(label, reasons) {
  const lines = reasons
    .slice(0, MAX_REASONS)
    .map((reason) => `- ${label}: ${inlineText(reason)}`);
  const omitted = reasons.length - lines.length;
  return omitted > 0 ? [...lines, `- (cut) ${omitted} more not shown.`] : lines;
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
  return (
    missing.length > 0 &&
    missing.every((id) => QUOTA_CLASSES.has(failureClasses[id]))
  );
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
        (QUOTA_CLASSES.has(last.failureClass) ||
          QUOTA_CLASSES.has(last.laneClass))),
  );
}

function extractCallerWorkflowPath(workflowRef) {
  const match = /^[^/\s]+\/[^/\s]+\/([^@\s]+)@/u.exec(
    String(workflowRef || "").trim(),
  );
  return match ? match[1] : "";
}

function parseRawChangedFiles(rawFile, { includeRenameSource = false } = {}) {
  const changedFiles = [];
  if (!rawFile || !fs.existsSync(rawFile)) return changedFiles;
  const rawText = fs.readFileSync(rawFile, "utf8");
  if (rawText.includes("\0")) {
    const tokens = rawText.split("\0");
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (!tok?.startsWith(":")) continue;
      const status = (tok.trim().split(/\s+/u).pop() || "").trim();
      const firstPath = tokens[i + 1] || "";
      if (status.startsWith("R") || status.startsWith("C")) {
        const newPath = tokens[i + 2] || "";
        if (includeRenameSource && status.startsWith("R") && firstPath) {
          changedFiles.push(firstPath);
        }
        if (newPath) changedFiles.push(newPath);
        i += 2;
      } else {
        if (firstPath) changedFiles.push(firstPath);
        i += 1;
      }
    }
  } else {
    for (const line of rawText.split(/\r?\n/u).filter(Boolean)) {
      const parts = line.split("\t");
      const status = (parts[0]?.trim().split(/\s+/u).pop() || "").trim();
      if (
        includeRenameSource &&
        status.startsWith("R") &&
        parts.length >= 3 &&
        parts[1]
      ) {
        changedFiles.push(parts[1]);
      }
      const p = parts[parts.length - 1] || "";
      if (p) changedFiles.push(p);
    }
  }
  return changedFiles;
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
  if (
    entryName.startsWith("automation-structured-output-") &&
    targets.outputsDir
  ) {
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

export function runPrPayloadAction(kind, env = process.env) {
  if (kind === "diff-meta-base-sha") {
    const meta = JSON.parse(fs.readFileSync(env.META_FILE, "utf8"));
    return String(meta.baseSha || "");
  }

  if (kind === "diff-select-paths") {
    if (env.COMBINED_DIFF_FILE && fs.existsSync(env.COMBINED_DIFF_FILE)) {
      const combined = fs.readFileSync(env.COMBINED_DIFF_FILE);
      let offset = 0;
      while (offset < combined.length && combined[offset] === 0x3a) {
        const metaEnd = combined.indexOf(0, offset);
        if (metaEnd === -1) break;
        const meta = combined.subarray(offset, metaEnd).toString("utf8");
        const status = (meta.trim().split(/\s+/u).pop() || "").trim();
        const path1End = combined.indexOf(0, metaEnd + 1);
        if (path1End === -1) break;
        if (status.startsWith("R") || status.startsWith("C")) {
          const path2End = combined.indexOf(0, path1End + 1);
          if (path2End === -1) break;
          offset = path2End + 1;
        } else {
          offset = path1End + 1;
        }
      }
      fs.writeFileSync(env.RAW_FILE, combined.subarray(0, offset));
      fs.writeFileSync(env.NUMSTAT_FILE, combined.subarray(offset));
    }
    fs.writeFileSync(
      env.SELECT_PAYLOAD,
      JSON.stringify({
        rawFile: env.RAW_FILE,
        numstatFile: env.NUMSTAT_FILE,
        pathsOutputFile: env.PATHS_FILE,
      }),
      "utf8",
    );
    return "";
  }

  if (kind === "pr-partition-payload") {
    const meta = JSON.parse(fs.readFileSync(env.META_FILE, "utf8"));
    const fast = env.ALL_AI_DISABLED === "true";
    const prefixKey = env.PARTITIONS_ARTIFACT
      ? "partitionsArtifactName"
      : "partitionArtifactPrefix";
    const prefixVal = env.PARTITIONS_ARTIFACT || env.PARTITION_PREFIX;
    fs.writeFileSync(
      env.PARTITION_PAYLOAD,
      JSON.stringify({
        rawFile: env.RAW_FILE,
        numstatFile: env.NUMSTAT_FILE,
        patchFile: fast ? "" : env.PATCH_FILE,
        requireFullPatches: !fast,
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
              contextOutDir: env.CONTEXT_DIR,
              partitionsOutDir: env.PARTITIONS_OUT_DIR,
            }),
        riskInputOutFile: env.RISK_FILE,
      }),
      "utf8",
    );
    return "";
  }

  if (kind === "owner-threat-model") {
    const content =
      readDefaultBranchOwnerThreatModel(env) ?? OWNER_THREAT_MODEL_FALLBACK;
    if (!env.CONTEXT_DIR || !fs.existsSync(env.CONTEXT_DIR)) {
      throw new Error(
        `CONTEXT_DIR does not exist: ${env.CONTEXT_DIR || "(unset)"}`,
      );
    }
    const dirs = [env.CONTEXT_DIR];
    const partitionsDir = env.PARTITIONS_OUT_DIR;
    if (partitionsDir && fs.existsSync(partitionsDir)) {
      dirs.push(partitionsDir);
      for (const entry of fs.readdirSync(partitionsDir, {
        withFileTypes: true,
      })) {
        if (entry.isDirectory()) {
          dirs.push(path.join(partitionsDir, entry.name));
        }
      }
    }
    for (const dir of dirs) {
      fs.writeFileSync(path.join(dir, "owner-threat-model.md"), content);
    }
    return "";
  }

  if (kind === "dependabot-tier-payload") {
    const data = JSON.parse(fs.readFileSync(env.DEPENDABOT_FILE, "utf8"));
    data.rawFile = env.RAW_FILE;
    const pf = env.STANDARDS_DIR
      ? path.join(
          env.STANDARDS_DIR,
          "components",
          "dependabot-policy",
          "policy.json",
        )
      : "";
    if (env.STANDARDS_OPT_IN !== "true") {
      data.policyError =
        "docs/conventions/source-control.yaml does not opt into melodic-software/standards";
    } else if (pf && fs.existsSync(pf)) {
      data.policyFile = pf;
    } else {
      data.policyError = "standards dependabot-policy/policy.json unavailable";
    }
    fs.writeFileSync(env.PAYLOAD_FILE, JSON.stringify(data), "utf8");
    return "";
  }

  if (kind === "pr-plan-stages") {
    const stage = env.STAGE || "all";
    const callerWorkflowPath = extractCallerWorkflowPath(env.WORKFLOW_REF);
    const workflowModifiedSkip =
      Boolean(env.BROKER_URL && env.BROKER_AUDIENCE) &&
      env.EVENT_NAME === "pull_request" &&
      Boolean(callerWorkflowPath) &&
      parseRawChangedFiles(env.RAW_FILE, {
        includeRenameSource: true,
      }).includes(callerWorkflowPath);
    const isAutoTier =
      env.DEPENDABOT_TIER === "auto" ||
      env.DEPENDABOT_TIER === "auto-merge-candidate";
    const isReviewTier =
      env.DEPENDABOT_TIER === "review" ||
      env.DEPENDABOT_TIER === "review-required" ||
      env.DEPENDABOT_TIER === "manual-review";
    let runCode =
      (stage === "all" || stage === "code-review") &&
      env.CODE_EN === "true" &&
      !isAutoTier &&
      env.CODE_CARRIED_FORWARD !== "true";
    const secCarriedForward = env.SEC_CARRIED_FORWARD === "true";
    let secSkip = !secCarriedForward && env.SEC_SKIP === "true";
    let secSkipReason = secCarriedForward ? "" : env.SEC_SKIP_REASON || "";
    let runSec = false;
    if (
      (stage === "all" || stage === "security-review") &&
      env.SEC_EN === "true" &&
      !isAutoTier &&
      !secCarriedForward
    ) {
      if (secSkip) {
        runSec = false;
      } else {
        runSec = true;
      }
    }
    let specSkip = env.SPEC_SKIP === "true";
    let runSpec =
      (stage === "all" || stage === "spec-verify") &&
      env.SPEC_EN === "true" &&
      !specSkip;
    let runTriage =
      stage === "all" ||
      stage === "bugbot-triage" ||
      stage === "external-reviewers";
    let runAutoMerge = stage === "all" && env.MERGE_EN === "true";
    if (workflowModifiedSkip) {
      runCode = false;
      runSec = false;
      runSpec = false;
      runTriage = false;
      runAutoMerge = false;
      process.stdout.write(
        `::warning::PR modifies caller workflow ${callerWorkflowPath}; skipping automated review stages on pull_request because the OIDC token broker rejects workflow-modified PR runs. Re-run via workflow_dispatch on the default branch if needed.\n`,
      );
    } else if (isAutoTier) {
      runTriage = false;
      runSpec = false;
      specSkip = true;
      secSkip = false;
      secSkipReason = "";
    } else if (isReviewTier) {
      runSpec = false;
      specSkip = true;
    }
    const enabledStages = [
      runCode ? "code-review" : "",
      runSec ? "security-review" : "",
      runSpec ? "spec-verify" : "",
      runTriage ? "bugbot-triage" : "",
    ].filter(Boolean);
    fs.writeFileSync(
      env.DAG_PAYLOAD,
      JSON.stringify({ enabledStages }),
      "utf8",
    );
    return [
      `run-code-review=${String(runCode)}`,
      `run-security-review=${String(runSec)}`,
      `run-spec-verify=${String(runSpec)}`,
      `spec-verify-skip=${String(specSkip)}`,
      `security-review-skip=${String(secSkip)}`,
      `security-review-skip-reason=${secSkipReason}`,
      `run-bugbot-triage=${String(runTriage)}`,
      `run-auto-merge=${String(runAutoMerge)}`,
      `workflow-modified-skip=${String(workflowModifiedSkip)}`,
      "",
    ].join("\n");
  }

  if (kind === "pr-reduce-payload") {
    hydrateSplitArtifactDirs(env);
    const sr = (env.SPEC_RESULTS || "").split(",");
    const specResult = sr.includes("success")
      ? "success"
      : sr.includes("failure")
        ? "failure"
        : "skipped";
    const sw = JSON.parse(env.SWITCH_FLAGS || "{}");
    const codeLegs = parseStageLegs(env.CODE_LEGS);
    const secLegs = parseStageLegs(env.SEC_LEGS);
    const specLegs = parseStageLegs(env.SPEC_LEGS);
    const runCode = env.RUN_CODE === "true";
    const runSec = env.RUN_SEC === "true";
    const ctxOk = env.CTX_RESULT === "success";
    const blocked = Boolean(
      sw.codexProviderDisabled || sw.automationOff || sw.automationLanesOff,
    );
    const summaryRaw = env.PARTITION_SUMMARY_JSON || "";
    const summaryKey = env.PARTITION_SUMMARY_FILE_KEY || "partitionSummaryFile";
    const summarySource = {
      [summaryKey]: env.SUMMARY_FILE,
      ...(summaryRaw ? { partitionSummary: JSON.parse(summaryRaw) } : {}),
    };
    const artifacts = loadPrVerdictArtifacts({
      partitions: listPartitions(readPartitionSummary(summarySource)),
      outputsDir: env.OUTPUTS_DIR ?? "",
      otelDir: env.OTEL_DIR ?? "",
      runAttempt: env.RUN_ATTEMPT ?? "",
    });
    const needCodeReview = needsCodexFallback({
      run: runCode,
      providerDisabled: Boolean(sw.codeProviderDisabled),
      reviewDisabled: Boolean(sw.codeReviewDisabled),
      legs: codeLegs,
      verdicts: artifacts.codeVerdictsByPartition,
      failureClasses: artifacts.codePartitionFailureClasses,
      contextOk: ctxOk,
      blocked,
    });
    const needSecurityReview = needsCodexFallback({
      run: runSec,
      providerDisabled: Boolean(sw.securityProviderDisabled),
      reviewDisabled: Boolean(sw.securityReviewDisabled),
      legs: secLegs,
      verdicts: artifacts.securityVerdictsByPartition,
      failureClasses: artifacts.securityPartitionFailureClasses,
      contextOk: ctxOk,
      blocked,
    });
    fs.writeFileSync(
      env.REDUCE_PAYLOAD,
      JSON.stringify({
        repository: env.REPOSITORY,
        prNumber: Number(env.PR_NUMBER || "0"),
        headSha: env.HEAD_SHA,
        baseRef: env.BASE_REF || "main",
        baseSha: env.BASE_SHA || "",
        mergeBase: env.MERGE_BASE || "",
        runId: Number(env.RUN_ID || "0"),
        mergeRiskTier: env.RISK_TIER || "medium",
        policyDigest: env.POLICY_DIGEST || "",
        ctxResult: env.CTX_RESULT,
        stage: env.STAGE,
        runCodeReview: runCode,
        runSecurityReview: runSec,
        runSpecVerify: env.RUN_SPEC === "true",
        specEnabled: env.SPEC_ENABLED === "true",
        specSkip: env.SPEC_SKIP === "true",
        specMode: env.SPEC_MODE || "",
        specResult,
        securitySkipReason: env.SEC_SKIP_REASON || "",
        securitySensitive: env.SEC_SENSITIVE !== "false",
        dependabotTier: env.DEPENDABOT_TIER || "not-dependabot",
        runAttempt: env.RUN_ATTEMPT,
        ...summarySource,
        ...(env.INCREMENTAL_PLAN_FILE
          ? { incrementalPlanFile: env.INCREMENTAL_PLAN_FILE }
          : {}),
        ...(env.REVIEW_STATE_OUT_FILE
          ? { reviewStateOutFile: env.REVIEW_STATE_OUT_FILE }
          : {}),
        ...(env.COMMENT_OUT || env.ARTIFACT_OUT
          ? {
              ...(env.COMMENT_OUT ? { commentOutFile: env.COMMENT_OUT } : {}),
              ...(env.ARTIFACT_OUT && env.GH_ARTIFACTS_DISABLED !== "true"
                ? { artifactOutFile: env.ARTIFACT_OUT }
                : {}),
              ...(env.GH_ARTIFACTS_DISABLED === "true"
                ? { artifactsDisabled: true }
                : {}),
              commentContext: {
                highRiskFiles: JSON.parse(env.HIGH_RISK_FILES || "[]"),
                overlapFindings: JSON.parse(env.OVERLAP_FINDINGS_JSON || "{}"),
                coverageMode: env.COVERAGE_MODE || "full",
                partitionCount: env.PARTITION_COUNT || "1",
                riskTier: env.RISK_TIER || "unknown",
                riskScore: env.RISK_SCORE || "0",
                dependabotTier: env.DEPENDABOT_TIER || "not-dependabot",
              },
            }
          : {}),
        structuredOutputsDir: env.OUTPUTS_DIR,
        otelOutputsDir: env.OTEL_DIR,
        commentsFile: env.COMMENTS_FILE,
        codeClaudeDisabled: env.CODE_DISABLED === "true",
        securityClaudeDisabled: env.SEC_DISABLED === "true",
        codeLegOutcomes: codeLegs,
        securityLegOutcomes: secLegs,
        codexProviderDisabled: Boolean(sw.codexProviderDisabled),
        isSameRepo: env.IS_SAME_REPO === "true",
        degradation: {
          ...sw,
          isSameRepo: env.IS_SAME_REPO === "true",
          specLegOutcomes: specLegs,
        },
        needCodeReview,
        needSecurityReview,
      }),
      "utf8",
    );
    return `needs-codex-fallback=${String(needCodeReview || needSecurityReview)}\n`;
  }

  if (kind === "pr-verdict-comment-payload") {
    const r = JSON.parse(env.REDUCED_JSON || "{}");
    const hr = JSON.parse(env.HIGH_RISK_FILES || "[]");
    const overlapsRaw = JSON.parse(env.OVERLAP_FINDINGS_JSON || "{}");
    const overlaps = Array.isArray(overlapsRaw)
      ? overlapsRaw
      : Array.isArray(overlapsRaw?.matches)
        ? overlapsRaw.matches
        : [];
    const arr = (v) => (Array.isArray(v) ? v : []);
    const partCount = env.PARTITION_COUNT || "1";
    const outcome = String(r.pipelineOutcome || "fail");
    const heading = headingForOutcome(r);
    const reviewer = (provenance) =>
      provenance === CODEX_FALLBACK_PROVENANCE
        ? " (Codex)"
        : String(provenance || "").startsWith("carried-forward:")
          ? " (carried-forward)"
          : "";
    const summaryParts = [
      `code=${String(r.codeVerdict || "fail")}${reviewer(r.codeProvenance)}`,
      `security=${String(r.securityVerdict || "fail")}${reviewer(r.securityProvenance)}`,
      `spec=${String(r.specStatus || "hold")}`,
      `risk=${env.RISK_TIER || "unknown"}(${env.RISK_SCORE || "0"})`,
      `partitions=${partCount}(${env.COVERAGE_MODE || "full"})`,
    ];
    const failureReasons = arr(r.failureReasons);
    const holdReasons = arr(r.holdReasons);
    const degradedReasons = arr(r.degradedReasons);
    const advisoryReasons = arr(r.advisoryReasons);
    const findingsSummary = arr(r.findingsSummary);
    const omittedFindings =
      Number(r.codeFindingsCount ?? 0) +
      Number(r.securityFindingsCount ?? 0) -
      findingsSummary.length;
    const detailLines = [
      ...reasonLines("Failure", failureReasons),
      ...reasonLines("Hold", holdReasons),
      ...reasonLines("Degraded", degradedReasons),
      ...reasonLines("Advisory", advisoryReasons),
      ...arr(hr).map((filePath) => `- High-risk file: ${inlineText(filePath)}`),
      ...overlaps.map(
        (m) =>
          `- Overlap with PR #${String(m?.prNumber ?? "?")}: ${inlineText(arr(m?.overlappingFiles).join(", "))}`,
      ),
      ...findingsSummary.map(
        (f) =>
          `- [${inlineText(f?.severity ?? "info")}] ${inlineText(f?.path)}:${String(f?.line ?? 0)} ${inlineText(f?.message)}${f?.action ? `; *Fix:* ${inlineText(f.action)}` : ""}`,
      ),
      ...(omittedFindings > 0
        ? [`- (cut) ${omittedFindings} more finding(s) not shown.`]
        : []),
    ];
    const judgeProvenance = sanitizeJudgeProvenance(r.judgeProvenance);
    fs.writeFileSync(
      env.COMMENT_PAYLOAD,
      JSON.stringify({
        heading,
        outcome,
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
        failureReasons,
        holdReasons,
        degradedReasons,
        advisoryReasons,
        highRiskFiles: arr(hr),
        overlapFindings: overlaps,
        findings: findingsSummary,
        ...(judgeProvenance !== undefined ? { judgeProvenance } : {}),
        ...(detailLines.length > 0
          ? { detailsSummary: "Details", detailsBody: detailLines.join("\n") }
          : {}),
        outputFile: env.COMMENT_OUT,
      }),
      "utf8",
    );
    return "";
  }

  if (kind === "pr-overlap-payload") {
    const meta = JSON.parse(fs.readFileSync(env.META_FILE, "utf8"));
    const openData =
      env.OVERLAP_OPEN_PRS_FILE && fs.existsSync(env.OVERLAP_OPEN_PRS_FILE)
        ? JSON.parse(fs.readFileSync(env.OVERLAP_OPEN_PRS_FILE, "utf8"))
        : { openPullRequests: [] };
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

  return null;
}
