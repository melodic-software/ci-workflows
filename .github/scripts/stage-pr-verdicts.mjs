import fs from "node:fs";
import path from "node:path";

import { sanitizeJudgeProvenance } from "#automation-core/presentation";

import {
  listPartitions,
  loadPrVerdictArtifacts,
  readPartitionSummary,
} from "../actions/run-automation-core/commands/pr-verdict-artifacts.ts";
import {
  buildPolicyReasonLines,
  codexAdvisorySummary,
  formatFindingLine,
  headingForOutcome,
  inlineText,
  reviewerBadge,
} from "../actions/run-automation-core/commands/pr-verdict-report.ts";
import { readJsonIfPresent } from "./stage-pr-diff-files.mjs";

const QUOTA_CLASSES = new Set(["rate-limit", "credit-stop", "limit-stop"]);

const str = (value, fallback = "") => String(value || fallback);
const knownCount = (value) => (Number.isInteger(value) && value >= 0 ? value : null);
const toArray = (value) => (Array.isArray(value) ? value : []);

function parseStageLegs(raw) {
  return str(raw)
    .split(";")
    .filter(Boolean)
    .map((row) => {
      const [leg, result, failureClass, laneClass, handoff] = row.split(",");
      return { leg, result, failureClass, laneClass, handoff: handoff === "true" };
    });
}

function splitReviewStopped(verdicts, failureClasses) {
  const missing = Object.keys(verdicts).filter((id) => verdicts[id] === null);
  return missing.length > 0 && missing.every((id) => QUOTA_CLASSES.has(failureClasses[id]));
}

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
  const artifactsDir = str(env.ARTIFACTS_DIR).trim();
  if (!artifactsDir || !fs.existsSync(artifactsDir)) return;
  const targets = {
    contextArtifact: str(env.CONTEXT_ARTIFACT).trim(),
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
      coverageMode: str(env.COVERAGE_MODE, "full"),
      partitionCount: str(env.PARTITION_COUNT, "1"),
      riskTier: str(env.RISK_TIER, "unknown"),
      riskScore: str(env.RISK_SCORE, "0"),
      dependabotTier: str(env.DEPENDABOT_TIER, "not-dependabot"),
    },
  };
}

function resolveSpecResult(specResultsRaw) {
  const results = str(specResultsRaw).split(",");
  if (results.includes("success")) return "success";
  return results.includes("failure") ? "failure" : "skipped";
}

function buildOptionalIncrementalFields(env) {
  const evidence = readJsonIfPresent(env.OWNER_RELEASE_FILE, null);
  const { codexAdvisoryReceipt, ...ownerRelease } = evidence ?? {};
  return {
    ...(env.INCREMENTAL_PLAN_FILE ? { incrementalPlanFile: env.INCREMENTAL_PLAN_FILE } : {}),
    ...(env.POLICY_INPUT_FILE ? { policyInputFile: env.POLICY_INPUT_FILE } : {}),
    ...(env.REVIEW_STATE_OUT_FILE ? { reviewStateOutFile: env.REVIEW_STATE_OUT_FILE } : {}),
    ...(env.SEMANTIC_CLASSIFIER_JSON
      ? { semanticClassifier: JSON.parse(env.SEMANTIC_CLASSIFIER_JSON) }
      : {}),
    ...(evidence ? { ownerRelease } : {}),
    ...(codexAdvisoryReceipt && { codexAdvisoryReceipt }),
    ...(env.CODEX_ADVISORY_DISABLED === "true" && { codexAdvisoryEnabled: false }),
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
    prNumber: Number(str(env.PR_NUMBER, "0")),
    headSha: env.HEAD_SHA,
    baseRef: str(env.BASE_REF),
    baseSha: str(env.BASE_SHA),
    mergeBase: str(env.MERGE_BASE),
    runId: Number(str(env.RUN_ID, "0")),
    mergeRiskTier: str(env.RISK_TIER, "medium"),
    mergeRiskEscalated: env.RISK_ESC === "true",
    mergeRiskEscalationReasons: parseJsonStringArray(env.RISK_ESC_REASONS),
    policyDigest: str(env.POLICY_DIGEST),
    ctxResult: env.CTX_RESULT,
    stage: env.STAGE,
    runCodeReview: env.RUN_CODE === "true",
    runSecurityReview: env.RUN_SEC === "true",
    runSpecVerify: env.RUN_SPEC === "true",
    specEnabled: env.SPEC_ENABLED === "true",
    specSkip: env.SPEC_SKIP === "true",
    specMode: str(env.SPEC_MODE),
    specResult: resolveSpecResult(env.SPEC_RESULTS),
    securitySkipReason: str(env.SEC_SKIP_REASON),
    securitySensitive: env.SEC_SENSITIVE !== "false",
    dependabotTier: str(env.DEPENDABOT_TIER, "not-dependabot"),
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

export function handlePrReducePayload(env) {
  hydrateSplitArtifactDirs(env);
  const sw = JSON.parse(env.SWITCH_FLAGS || "{}");
  const legs = {
    code: parseStageLegs(env.CODE_LEGS),
    sec: parseStageLegs(env.SEC_LEGS),
    spec: parseStageLegs(env.SPEC_LEGS),
  };
  const ctxOk = env.CTX_RESULT === "success";
  const blocked = Boolean(sw.codexProviderDisabled || sw.automationOff || sw.automationLanesOff);
  const summaryKey = str(env.PARTITION_SUMMARY_FILE_KEY, "partitionSummaryFile");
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

function buildVerdictSummaryLine(env, r, partCount) {
  const parts = [
    `code=${str(r.codeVerdict, "fail")}${reviewerBadge(str(r.codeProvenance))}`,
    `security=${str(r.securityVerdict, "fail")}${reviewerBadge(str(r.securityProvenance))}`,
    `spec=${str(r.specStatus, "hold")}`,
    `risk=${str(env.RISK_TIER, "unknown")}(${str(env.RISK_SCORE, "0")})`,
    `partitions=${partCount}(${str(env.COVERAGE_MODE, "full")})`,
    ...codexAdvisorySummary(r.codexAdvisory),
  ];
  return parts.join(" | ");
}

function buildVerdictCommentPayloadObject(env, r, highRiskFiles, overlaps) {
  const partCount = str(env.PARTITION_COUNT, "1");
  const detailLines = buildVerdictDetailLines(r, highRiskFiles, overlaps);
  const judgeProvenance = sanitizeJudgeProvenance(r.judgeProvenance);
  return {
    heading: headingForOutcome(r),
    outcome: str(r.pipelineOutcome, "fail"),
    sha: str(env.HEAD_SHA),
    headSha: str(env.HEAD_SHA),
    summary: buildVerdictSummaryLine(env, r, partCount),
    codeVerdict: str(r.codeVerdict, "fail"),
    codeProvenance: str(r.codeProvenance),
    codeFindingsCount: knownCount(r.codeFindingsCount),
    securityVerdict: str(r.securityVerdict, "fail"),
    securityProvenance: str(r.securityProvenance),
    securitySkipReason: str(r.securitySkipReason),
    securityFindingsCount: knownCount(r.securityFindingsCount),
    specStatus: str(r.specStatus, "hold"),
    specProvenance: str(r.specProvenance),
    verifyHold: Boolean(r.verifyHold),
    coverageMode: str(env.COVERAGE_MODE, "full"),
    partitionCount: partCount,
    riskTier: str(env.RISK_TIER, "unknown"),
    riskScore: str(env.RISK_SCORE, "0"),
    dependabotTier: str(env.DEPENDABOT_TIER, "not-dependabot"),
    failureReasons: toArray(r.failureReasons),
    holdReasons: toArray(r.holdReasons),
    degradedReasons: toArray(r.degradedReasons),
    advisoryReasons: toArray(r.advisoryReasons),
    codexAdvisory: r.codexAdvisory,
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

export function handlePrVerdictCommentPayload(env) {
  const r = JSON.parse(env.REDUCED_JSON || "{}");
  const highRiskFiles = toArray(JSON.parse(env.HIGH_RISK_FILES || "[]"));
  const overlaps = normalizeOverlaps(JSON.parse(env.OVERLAP_FINDINGS_JSON || "{}"));
  const payload = buildVerdictCommentPayloadObject(env, r, highRiskFiles, overlaps);
  fs.writeFileSync(env.COMMENT_PAYLOAD, JSON.stringify(payload), "utf8");
  return "";
}
