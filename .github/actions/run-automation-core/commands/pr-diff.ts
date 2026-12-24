/**
 * PR diff selection and partitioning subcommands for `run-automation-core`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  type CombinedDiffFile,
  combineDiffNumstat,
  MAX_PARTITIONS,
  parseGitDiffNumstat,
  parseGitDiffRaw,
  partitionPrDiff,
  renderStageStepSummary,
  selectPathsForPatchFetch,
  sha256Hex,
  splitUnifiedDiffByFile,
  stripBiDiControlChars,
} from "#automation-core";
import type { FinalizedPartition } from "#automation-core/capabilities/diff-partitioning";

import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { writeTextFile } from "./payload.ts";
import { buildVerifiedBannerCopyMap } from "./pr-diff-banner.ts";
import { loadWorkspaceConfig, readPayload } from "./shared.ts";

function readTextIfPresent(file: unknown): string {
  return file && existsSync(String(file)) ? readFileSync(String(file), "utf8") : "";
}

function readMergedDiff(payload: Readonly<Record<string, unknown>>): readonly CombinedDiffFile[] {
  return combineDiffNumstat(
    parseGitDiffRaw(readTextIfPresent(payload.rawFile)),
    parseGitDiffNumstat(readTextIfPresent(payload.numstatFile)),
  );
}

function handleSelectDiffPaths(ctx: CommandExecutionContext): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const merged = readMergedDiff(payload);
  const selection = selectPathsForPatchFetch(merged);
  if (payload.pathsOutputFile) {
    writeTextFile(
      String(payload.pathsOutputFile),
      selection.pathsToFetch.length > 0 ? `${selection.pathsToFetch.join("\0")}\0` : "",
    );
  }
  return {
    outputs: {
      "result-json": JSON.stringify({
        totalFiles: merged.length,
        pathsToFetchCount: selection.pathsToFetch.length,
        preclassifiedTier3: selection.preclassifiedTier3,
      }),
    },
    summaryMarkdown: "",
  };
}

const COMMENT_OPEN = "<!--";
const COMMENT_CLOSE = "-->";
const SHORTEST_COMMENT = "<!-->";

const ESCAPED_CHARACTER = /\\[\\`<]/u;
const CODE_FENCE =
  /^(?:[ \t>]|[-*+][ \t]|\d{1,9}[.)][ \t])*(?<fence>`{3,}(?![^`\n]*`)|~{3,})[\s\S]*?(?:^[ \t>]*\k<fence>|$(?![\s\S]))/mu;
const CODE_SPAN = /`[^`\n]+`/u;
const LITERAL_TEXT_OR_COMMENT_OPEN = new RegExp(
  [ESCAPED_CHARACTER, CODE_FENCE, CODE_SPAN, { source: COMMENT_OPEN }]
    .map(({ source }) => source)
    .join("|"),
  "gmu",
);

function visibleText(markdown: string): string {
  const text = stripBiDiControlChars(markdown);
  const scanner = new RegExp(LITERAL_TEXT_OR_COMMENT_OPEN);
  let visible = "";
  let cursor = 0;
  for (let found = scanner.exec(text); found !== null; found = scanner.exec(text)) {
    if (found[0] !== COMMENT_OPEN) continue;
    const close = text.indexOf(
      COMMENT_CLOSE,
      found.index + SHORTEST_COMMENT.length - COMMENT_CLOSE.length,
    );
    if (close < 0) break;
    visible += text.slice(cursor, found.index);
    cursor = close + COMMENT_CLOSE.length;
    scanner.lastIndex = cursor;
  }
  return visible + text.slice(cursor);
}

function hasStructuredAcceptanceCriteriaInBody(body: string): boolean {
  const match = /^(#{1,4})\s+acceptance\s+criteria\b[^\n]*\n([\s\S]*)/imu.exec(body);
  if (!match) {
    return false;
  }
  const level = (match[1] ?? "##").length;
  const endHeading = new RegExp(`\\n#{1,${level}}\\s`, "u");
  const section = (match[2] ?? "").split(endHeading)[0] ?? "";
  return /^\s*(?:[-*]|\d+\.)\s+(?:\[[ xX]\]\s+)?\S/mu.test(section);
}

interface LinkedIssue {
  readonly number: number;
  readonly body: string;
}

function readLinkedIssues(payload: Readonly<Record<string, unknown>>): readonly LinkedIssue[] {
  if (!Array.isArray(payload.linkedIssues)) {
    return [];
  }
  return payload.linkedIssues
    .filter(
      (issue): issue is { number: unknown; body: unknown } =>
        typeof issue === "object" && issue !== null,
    )
    .map((issue) => ({
      number: Number(issue.number),
      body: typeof issue.body === "string" ? visibleText(issue.body) : "",
    }))
    .filter((issue) => Number.isInteger(issue.number) && issue.number > 0);
}

function resolveHasLinkedIssueCriteria(
  payload: Readonly<Record<string, unknown>>,
  body: string,
  linkedIssues: readonly LinkedIssue[],
): boolean {
  if (typeof payload.hasLinkedIssueCriteria === "boolean") {
    return payload.hasLinkedIssueCriteria;
  }
  if (typeof payload.linkedIssueCriteriaCount === "number") {
    return payload.linkedIssueCriteriaCount > 0;
  }
  return (
    linkedIssues.some((issue) => hasStructuredAcceptanceCriteriaInBody(issue.body)) ||
    hasStructuredAcceptanceCriteriaInBody(body)
  );
}

function computePartitionContentHash(coverageMode: string, partition: FinalizedPartition): string {
  return sha256Hex(
    JSON.stringify({
      coverage_mode: coverageMode,
      partition_mode: partition.partitionMode,
      files: [...partition.requiredFilesReviewed].sort((a, b) => (a < b ? -1 : Number(a > b))),
      diff_text: partition.diffText,
    }),
  );
}

function handlePartitionPrDiff(ctx: CommandExecutionContext): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const merged = readMergedDiff(payload);
  const patchesByPath = splitUnifiedDiffByFile(readTextIfPresent(payload.patchFile));
  const prNumber = Number(payload.prNumber ?? 0);
  const headSha = String(payload.headSha ?? "");
  const baseRef = String(payload.baseRef ?? "");
  const mergeBase = String(payload.mergeBase ?? "");
  const title = stripBiDiControlChars(String(payload.title ?? ""));
  const body = visibleText(String(payload.body ?? ""));
  const linkedIssues = readLinkedIssues(payload);
  const commitsCount = Number(payload.commitsCount ?? 1);
  const commitsTruncated = Boolean(payload.commitsTruncated);
  const contextArtifactName = String(
    payload.contextArtifactName ?? `automation-pr-context-${prNumber}`,
  );
  const partitionsArtifactName = String(
    payload.partitionsArtifactName ?? `automation-pr-partitions-${prNumber}`,
  );

  const { config } = loadWorkspaceConfig(ctx);

  const verifiedCopyMap = buildVerifiedBannerCopyMap({
    files: merged,
    patchesByPath,
    cwd: ctx.workspaceDir,
    explicitMap: payload.verifiedCopyMap,
  });

  const plan = partitionPrDiff({
    files: merged,
    patchesByPath,
    verifiedCopyMap,
    prNumber,
    headSha,
    baseRef,
    mergeBase,
    title,
    body,
    requireFullPatches:
      typeof payload.requireFullPatches === "boolean" ? payload.requireFullPatches : true,
  });

  const prContextPayload = {
    kind: "review-pull-request",
    pr_number: prNumber,
    head_sha: headSha,
    base_ref: baseRef,
    merge_base: mergeBase,
    title,
    body,
    coverage_mode: plan.coverageMode,
    tier: plan.tier,
    partition_count: plan.partitions.length,
    files: plan.riskInputFiles,
    deduped_summary: plan.dedupedSummary,
    files_truncated: false,
    commits_truncated: commitsTruncated,
    linked_issues: linkedIssues,
  };
  const prContextJson = JSON.stringify(prContextPayload, null, 2);

  const matrixPartitions = plan.partitions.map((p) => ({
    id: p.id,
    partition_id: p.partitionId,
    artifact: plan.tier === 1 ? contextArtifactName : partitionsArtifactName,
  }));

  const partitionSummary = {
    schema_version: 1,
    pr_number: prNumber,
    head_sha: headSha,
    tier: plan.tier,
    coverage_mode: plan.coverageMode,
    partition_count: plan.partitions.length,
    deduped_summary: plan.dedupedSummary,
    unseen_files: plan.unseenFiles,
    partitions: plan.partitions.map((p) => ({
      id: p.id,
      partitionId: p.partitionId,
      partitionMode: p.partitionMode,
      diffFile: p.diffFile,
      byteLength: p.byteLength,
      fileCount: p.fileCount,
      contentHash: computePartitionContentHash(plan.coverageMode, p),
      requiredFilesReviewed: p.requiredFilesReviewed,
    })),
  };

  if (payload.riskInputOutFile) {
    const specSkipPaths = config.stages["spec-verify"]?.skipPaths;
    const mergeRiskEscalateOn = config.stages["merge-risk"]?.escalateOn;
    const hasLinkedIssueCriteria = resolveHasLinkedIssueCriteria(payload, body, linkedIssues);
    writeTextFile(
      String(payload.riskInputOutFile),
      JSON.stringify({
        files: plan.riskInputFiles,
        commitsCount,
        filesTruncated: false,
        commitsTruncated,
        ...(specSkipPaths && specSkipPaths.length > 0 ? { skipPaths: specSkipPaths } : {}),
        ...(mergeRiskEscalateOn && mergeRiskEscalateOn.length > 0
          ? { escalateOn: mergeRiskEscalateOn }
          : {}),
        hasLinkedIssueCriteria,
      }),
    );
  }

  if (payload.contextOutDir) {
    const ctxDir = String(payload.contextOutDir);
    mkdirSync(ctxDir, { recursive: true });
    writeFileSync(path.join(ctxDir, "pr-context.json"), prContextJson, "utf8");
    writeFileSync(
      path.join(ctxDir, "partition-summary.json"),
      JSON.stringify(partitionSummary, null, 2),
      "utf8",
    );
    if (plan.tier === 1 && plan.partitions[0]) {
      writeFileSync(path.join(ctxDir, "pr.diff"), plan.partitions[0].diffText, "utf8");
      writeFileSync(
        path.join(ctxDir, "manifest.json"),
        JSON.stringify(plan.partitions[0].manifest, null, 2),
        "utf8",
      );
    }
  }

  if (plan.tier >= 2 && payload.partitionsOutDir) {
    const baseDir = String(payload.partitionsOutDir);
    for (const p of plan.partitions.slice(0, MAX_PARTITIONS)) {
      const pDir = path.join(baseDir, p.id);
      mkdirSync(pDir, { recursive: true });
      writeFileSync(path.join(pDir, p.diffFile), p.diffText, "utf8");
      writeFileSync(path.join(pDir, "manifest.json"), JSON.stringify(p.manifest, null, 2), "utf8");
      writeFileSync(path.join(pDir, "pr-context.json"), prContextJson, "utf8");
    }
  }

  const compactPartitionSummary = {
    coverage_mode: plan.coverageMode,
    partitions: plan.partitions.map((p) => ({
      id: p.id,
      partitionId: p.partitionId,
      requiredFilesReviewed: [],
    })),
  };

  return {
    outputs: {
      "result-json": JSON.stringify(plan.summary),
      "partition-count": String(plan.partitions.length),
      "coverage-mode": plan.coverageMode,
      "partition-matrix": JSON.stringify({ partition: matrixPartitions }),
      "partition-summary-json": JSON.stringify(compactPartitionSummary),
    },
    summaryMarkdown: renderStageStepSummary({
      stageId: "diff-partition",
      status: "pass",
      summary: `Partitioned ${plan.summary.reviewableFiles} reviewable file(s) (${plan.summary.totalFiles} total) into ${plan.partitions.length} partition(s) [tier=${plan.tier}, coverage=${plan.coverageMode}]`,
      detailsBody: `tier=${plan.tier}, coverageMode=${plan.coverageMode}, partitions=${plan.partitions.length}, reviewableBytes=${plan.summary.totalReviewableBytes}`,
    }),
  };
}

export const PR_DIFF_COMMANDS: readonly [
  string,
  (ctx: CommandExecutionContext) => CommandResult,
][] = [
  ["select-diff-paths", handleSelectDiffPaths],
  ["partition-pr-diff", handlePartitionPrDiff],
];
