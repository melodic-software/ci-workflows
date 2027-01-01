import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  type CombinedDiffFile,
  combineDiffNumstat,
  describeCriteriaNames,
  extractAcceptanceCriteria,
  hasCompleteBugReproSections,
  isAnsweredSectionText,
  MAX_PARTITIONS,
  parseGitDiffNumstat,
  parseGitDiffRaw,
  partitionPrDiff,
  renderStageStepSummary,
  selectPathsForPatchFetch,
  sha256Hex,
  splitEditedRenames,
  splitUnifiedDiffByFile,
  stripBiDiControlChars,
  touchesProtectedPath,
  visibleText,
} from "#automation-core";
import type { FinalizedPartition } from "#automation-core/capabilities/diff-partitioning";
import { globMatchesPath } from "#automation-core/runtime";
import { readTextRules, type TextRules } from "#automation-core/text-rules";
import { compareCodeUnits } from "#automation-core/types";

import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { writeTextFile } from "./payload.ts";
import { buildVerifiedBannerCopyMap } from "./pr-diff-banner.ts";
import { loadWorkspaceConfig, readPayload } from "./shared.ts";
import { markVendoredFiles } from "./vendored-paths.ts";

function readTextIfPresent(file: unknown): string {
  return file && existsSync(String(file)) ? readFileSync(String(file), "utf8") : "";
}

type WorkspaceConfig = ReturnType<typeof loadWorkspaceConfig>["config"];

function markPaths(
  files: readonly CombinedDiffFile[],
  { globs, usesSkipPaths }: { readonly globs: readonly string[]; readonly usesSkipPaths: boolean },
): readonly CombinedDiffFile[] {
  const isSkipped = (name: string) => globs.some((glob) => globMatchesPath(glob, name));
  return files.map((file) => ({
    ...file,
    isSkippedPath:
      usesSkipPaths &&
      !touchesProtectedPath([file]) &&
      isSkipped(file.filename) &&
      isSkipped(file.oldFilename ?? file.filename),
    comesFromSkippedPath: Boolean(file.oldFilename) && isSkipped(file.oldFilename ?? ""),
    isProtectedPath: touchesProtectedPath([{ filename: file.filename }]),
  }));
}

function readMergedDiff(
  payload: Readonly<Record<string, unknown>>,
  workspaceDir: string,
  { stages }: WorkspaceConfig,
): readonly CombinedDiffFile[] {
  const files = combineDiffNumstat(
    parseGitDiffRaw(readTextIfPresent(payload.rawFile)),
    parseGitDiffNumstat(readTextIfPresent(payload.numstatFile)),
  );
  return markPaths(markVendoredFiles(files, workspaceDir), {
    globs: stages["diff-partitioning"]?.skipPaths ?? [],
    usesSkipPaths: Boolean(payload.usesSkipPaths),
  });
}

function handleSelectDiffPaths(ctx: CommandExecutionContext): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const merged = readMergedDiff(payload, ctx.workspaceDir, loadWorkspaceConfig(ctx).config);
  const selection = selectPathsForPatchFetch(merged);
  const nulList = (names: readonly string[]) => names.map((name) => `${name}\0`).join("");
  const { paths, renames } = payload.renamesOutputFile
    ? splitEditedRenames(merged, selection.pathsToFetch)
    : { paths: selection.pathsToFetch, renames: [] };
  if (payload.pathsOutputFile) writeTextFile(String(payload.pathsOutputFile), nulList(paths));
  if (payload.renamesOutputFile) {
    writeTextFile(
      String(payload.renamesOutputFile),
      nulList(renames.flatMap(({ oldName, newName }) => [oldName, newName])),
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

function hasStructuredAcceptanceCriteriaInBody(body: string, textRules: TextRules): boolean {
  const section = extractAcceptanceCriteria(body, textRules);
  if (!isAnsweredSectionText(section, textRules)) {
    return false;
  }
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
  textRules: TextRules,
): boolean {
  if (typeof payload.hasLinkedIssueCriteria === "boolean") {
    return payload.hasLinkedIssueCriteria;
  }
  if (typeof payload.linkedIssueCriteriaCount === "number") {
    return payload.linkedIssueCriteriaCount > 0;
  }
  return (
    linkedIssues.some(
      (issue) =>
        hasStructuredAcceptanceCriteriaInBody(issue.body, textRules) ||
        hasCompleteBugReproSections(issue.body, textRules),
    ) || hasStructuredAcceptanceCriteriaInBody(body, textRules)
  );
}

function computePartitionContentHash(coverageMode: string, partition: FinalizedPartition): string {
  return sha256Hex(
    JSON.stringify({
      coverage_mode: coverageMode,
      partition_mode: partition.partitionMode,
      files: [...partition.requiredFilesReviewed].sort(compareCodeUnits),
      diff_text: partition.diffText,
    }),
  );
}

type PartitionPlan = ReturnType<typeof partitionPrDiff>;
type Payload = Readonly<Record<string, unknown>>;

interface ReviewedPullRequest {
  readonly prNumber: number;
  readonly headSha: string;
  readonly baseRef: string;
  readonly mergeBase: string;
  readonly title: string;
  readonly body: string;
  readonly linkedIssues: readonly LinkedIssue[];
  readonly commitsCount: number;
  readonly commitsTruncated: boolean;
}

function readPullRequest(payload: Payload): ReviewedPullRequest {
  return {
    prNumber: Number(payload.prNumber ?? 0),
    headSha: String(payload.headSha ?? ""),
    baseRef: String(payload.baseRef ?? ""),
    mergeBase: String(payload.mergeBase ?? ""),
    title: stripBiDiControlChars(String(payload.title ?? "")),
    body: visibleText(String(payload.body ?? "")),
    linkedIssues: readLinkedIssues(payload),
    commitsCount: Number(payload.commitsCount ?? 1),
    commitsTruncated: Boolean(payload.commitsTruncated),
  };
}

function renderPrContext(
  pullRequest: ReviewedPullRequest,
  plan: PartitionPlan,
  textRules: TextRules,
): string {
  const context = {
    kind: "review-pull-request",
    pr_number: pullRequest.prNumber,
    head_sha: pullRequest.headSha,
    base_ref: pullRequest.baseRef,
    merge_base: pullRequest.mergeBase,
    title: pullRequest.title,
    body: pullRequest.body,
    coverage_mode: plan.coverageMode,
    tier: plan.tier,
    partition_count: plan.partitions.length,
    files: plan.riskInputFiles,
    deduped_summary: plan.dedupedSummary,
    files_truncated: false,
    commits_truncated: pullRequest.commitsTruncated,
    linked_issues: pullRequest.linkedIssues,
    criteria_names: describeCriteriaNames(textRules),
  };
  return JSON.stringify(context, null, 2);
}

function renderPartitionSummary(
  { prNumber, headSha }: ReviewedPullRequest,
  plan: PartitionPlan,
): string {
  const summary = {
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
  return JSON.stringify(summary, null, 2);
}

function writeRiskInput(
  payload: Payload,
  { stages }: WorkspaceConfig,
  pullRequest: ReviewedPullRequest,
  plan: PartitionPlan,
  textRules: TextRules,
): void {
  if (!payload.riskInputOutFile) return;
  const escalateOn = stages["merge-risk"]?.escalateOn ?? [];
  const mergeRiskEnabled = stages["merge-risk"]?.enabled ?? true;
  const { body, linkedIssues, commitsCount, commitsTruncated } = pullRequest;
  writeTextFile(
    String(payload.riskInputOutFile),
    JSON.stringify({
      files: plan.riskInputFiles,
      commitsCount,
      filesTruncated: false,
      commitsTruncated,
      mergeRiskEnabled,
      ...(escalateOn.length > 0 ? { escalateOn } : {}),
      hasLinkedIssueCriteria: resolveHasLinkedIssueCriteria(payload, body, linkedIssues, textRules),
    }),
  );
}

function writeFolder(folder: string, files: Readonly<Record<string, string>>): void {
  mkdirSync(folder, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(path.join(folder, name), text, "utf8");
  }
}

function writeContextFolder(
  folder: string,
  pullRequest: ReviewedPullRequest,
  plan: PartitionPlan,
  textRules: TextRules,
): void {
  const [onlyPartition] = plan.tier === 1 ? plan.partitions : [];
  writeFolder(folder, {
    "pr-context.json": renderPrContext(pullRequest, plan, textRules),
    "partition-summary.json": renderPartitionSummary(pullRequest, plan),
    ...Object.fromEntries(plan.partitions.map((p) => [p.diffFile, p.diffText])),
    ...(onlyPartition && { "manifest.json": JSON.stringify(onlyPartition.manifest, null, 2) }),
  });
}

function writePartitionFolders(
  baseFolder: string,
  pullRequest: ReviewedPullRequest,
  plan: PartitionPlan,
  textRules: TextRules,
): void {
  if (plan.tier === 1) return;
  const context = renderPrContext(pullRequest, plan, textRules);
  for (const partition of plan.partitions.slice(0, MAX_PARTITIONS)) {
    writeFolder(path.join(baseFolder, partition.id), {
      [partition.diffFile]: partition.diffText,
      "manifest.json": JSON.stringify(partition.manifest, null, 2),
      "pr-context.json": context,
    });
  }
}

function resolveReviewArtifact(payload: Payload, prNumber: number, plan: PartitionPlan): string {
  return plan.tier === 1
    ? String(payload.contextArtifactName ?? `automation-pr-context-${prNumber}`)
    : String(payload.partitionsArtifactName ?? `automation-pr-partitions-${prNumber}`);
}

function describePartitionPlan(plan: PartitionPlan, artifact: string): CommandResult {
  const matrix = plan.partitions.map((p) => ({ id: p.id, partition_id: p.partitionId, artifact }));
  const compactSummary = {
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
      "partition-matrix": JSON.stringify({ partition: matrix }),
      "partition-summary-json": JSON.stringify(compactSummary),
    },
    summaryMarkdown: renderStageStepSummary({
      stageId: "diff-partition",
      status: "pass",
      summary: `Partitioned ${plan.summary.reviewableFiles} reviewable file(s) (${plan.summary.totalFiles} total) into ${plan.partitions.length} partition(s) [tier=${plan.tier}, coverage=${plan.coverageMode}]`,
      detailsBody: `tier=${plan.tier}, coverageMode=${plan.coverageMode}, partitions=${plan.partitions.length}, reviewableBytes=${plan.summary.totalReviewableBytes}`,
    }),
  };
}

function resolveMaxPartitions(payload: Payload): number | undefined {
  const raw = payload.maxPartitions ?? process.env.AUTOMATION_MAX_PARTITIONS;
  if (raw === undefined || raw === null || raw === "") return undefined;
  const parsed = typeof raw === "number" ? raw : Number.parseInt(String(raw).trim(), 10);
  if (!Number.isInteger(parsed) || parsed < 1) return undefined;
  return Math.min(parsed, MAX_PARTITIONS);
}

function handlePartitionPrDiff(ctx: CommandExecutionContext): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const { config } = loadWorkspaceConfig(ctx);
  const files = readMergedDiff(payload, ctx.workspaceDir, config);
  const patchesByPath = splitUnifiedDiffByFile(readTextIfPresent(payload.patchFile));
  const pullRequest = readPullRequest(payload);
  const { prNumber, headSha, baseRef, mergeBase, title, body } = pullRequest;
  const maxPartitions = resolveMaxPartitions(payload);
  const plan = partitionPrDiff({
    files,
    patchesByPath,
    verifiedCopyMap: buildVerifiedBannerCopyMap({
      files,
      patchesByPath,
      cwd: ctx.workspaceDir,
      explicitMap: payload.verifiedCopyMap,
    }),
    prNumber,
    headSha,
    baseRef,
    mergeBase,
    title,
    body,
    requireFullPatches:
      typeof payload.requireFullPatches === "boolean" ? payload.requireFullPatches : true,
    ...(maxPartitions === undefined ? {} : { maxPartitions }),
  });
  const textRules = readTextRules(process.env.STANDARDS_DIR);
  writeRiskInput(payload, config, pullRequest, plan, textRules);
  if (payload.contextOutDir) {
    writeContextFolder(String(payload.contextOutDir), pullRequest, plan, textRules);
  }
  if (payload.partitionsOutDir) {
    writePartitionFolders(String(payload.partitionsOutDir), pullRequest, plan, textRules);
  }
  return describePartitionPlan(plan, resolveReviewArtifact(payload, prNumber, plan));
}

export const PR_DIFF_COMMANDS: readonly [
  string,
  (ctx: CommandExecutionContext) => CommandResult,
][] = [
  ["select-diff-paths", handleSelectDiffPaths],
  ["partition-pr-diff", handlePartitionPrDiff],
];
