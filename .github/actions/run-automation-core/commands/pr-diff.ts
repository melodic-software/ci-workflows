/**
 * PR diff selection and partitioning subcommands for `run-automation-core`.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  combineDiffNumstat,
  MAX_PARTITIONS,
  parseGitDiffNumstat,
  parseGitDiffRaw,
  partitionPrDiff,
  renderStageStepSummary,
  selectPathsForPatchFetch,
  splitUnifiedDiffByFile,
} from "#automation-core";
import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { buildVerifiedBannerCopyMap } from "./pr-diff-banner.ts";
import { computePartitionMaxTurns } from "./pr-diff-turns.ts";
import { loadWorkspaceConfig, readPayload } from "./shared.ts";

export { computePartitionMaxTurns };

interface DiffPartitionEntry {
  readonly id: string;
  readonly partitionId?: string | undefined;
  readonly partitionMode?: string | undefined;
  readonly diffFile: string;
  readonly diffText: string;
  readonly byteLength: number;
  readonly fileCount: number;
  readonly requiredFilesReviewed: readonly string[];
  readonly manifest: unknown;
}

interface PartitionPlanResult {
  readonly tier: number;
  readonly coverageMode: string;
  readonly partitions: readonly DiffPartitionEntry[];
  readonly riskInputFiles: readonly unknown[];
  readonly dedupedSummary: unknown;
  readonly summary: {
    readonly reviewableFiles: number;
    readonly totalFiles: number;
    readonly totalReviewableBytes: number;
  };
}

function handleSelectDiffPaths(ctx: CommandExecutionContext): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const rawText =
    payload.rawFile && existsSync(String(payload.rawFile))
      ? readFileSync(String(payload.rawFile), "utf8")
      : "";
  const numstatText =
    payload.numstatFile && existsSync(String(payload.numstatFile))
      ? readFileSync(String(payload.numstatFile), "utf8")
      : "";
  const merged = combineDiffNumstat(
    parseGitDiffRaw(rawText),
    parseGitDiffNumstat(numstatText),
  );
  const selection = selectPathsForPatchFetch(merged);
  if (payload.pathsOutputFile) {
    const outPath = String(payload.pathsOutputFile);
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(
      outPath,
      selection.pathsToFetch.length > 0
        ? `${selection.pathsToFetch.join("\0")}\0`
        : "",
      "utf8",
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

function hasStructuredAcceptanceCriteriaInBody(body: string): boolean {
  const match = /^(#{1,4})\s+acceptance\s+criteria\b[^\n]*\n([\s\S]*)/imu.exec(
    body,
  );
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

function readLinkedIssues(
  payload: Readonly<Record<string, unknown>>,
): readonly LinkedIssue[] {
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
      body: typeof issue.body === "string" ? issue.body : "",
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
    linkedIssues.some((issue) =>
      hasStructuredAcceptanceCriteriaInBody(issue.body),
    ) || hasStructuredAcceptanceCriteriaInBody(body)
  );
}

function computePartitionContentHash(
  coverageMode: string,
  partition: DiffPartitionEntry,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        coverage_mode: coverageMode,
        partition_mode: partition.partitionMode ?? "full",
        files: [...partition.requiredFilesReviewed].sort(),
        diff_text: partition.diffText,
      }),
      "utf8",
    )
    .digest("hex");
}

function handlePartitionPrDiff(ctx: CommandExecutionContext): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const rawText =
    payload.rawFile && existsSync(String(payload.rawFile))
      ? readFileSync(String(payload.rawFile), "utf8")
      : "";
  const numstatText =
    payload.numstatFile && existsSync(String(payload.numstatFile))
      ? readFileSync(String(payload.numstatFile), "utf8")
      : "";
  const patchText =
    payload.patchFile && existsSync(String(payload.patchFile))
      ? readFileSync(String(payload.patchFile), "utf8")
      : "";
  const merged = combineDiffNumstat(
    parseGitDiffRaw(rawText),
    parseGitDiffNumstat(numstatText),
  );
  const patchesByPath = splitUnifiedDiffByFile(patchText);
  const prNumber = Number(payload.prNumber ?? 0);
  const headSha = String(payload.headSha ?? "");
  const baseRef = String(payload.baseRef ?? "main");
  const mergeBase = String(payload.mergeBase ?? "");
  const title = String(payload.title ?? "");
  const body = String(payload.body ?? "");
  const linkedIssues = readLinkedIssues(payload);
  const commitsCount = Number(payload.commitsCount ?? 1);
  const commitsTruncated = Boolean(payload.commitsTruncated);
  const contextArtifactName = String(
    payload.contextArtifactName ?? `automation-pr-context-${prNumber}`,
  );
  const partitionsArtifactName = String(
    payload.partitionsArtifactName ?? `automation-pr-partitions-${prNumber}`,
  );

  const { config } = loadWorkspaceConfig(ctx, {
    promoteStaleVerifiers: Boolean(
      ctx.promoteStaleVerifiers || payload.promoteStaleVerifiers,
    ),
  });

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
      typeof payload.requireFullPatches === "boolean"
        ? payload.requireFullPatches
        : true,
  }) as PartitionPlanResult;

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

  const stageFloor = Math.max(
    config.execution.stages["code-review"]?.maxTurns ?? 35,
    config.execution.stages["security-review"]?.maxTurns ?? 40,
  );

  const matrixPartitions = plan.partitions.map((p) => {
    const scaledMaxTurns = computePartitionMaxTurns(p, stageFloor);
    return {
      id: p.id,
      partition_id: p.partitionId ?? `p${p.id}`,
      artifact: plan.tier === 1 ? contextArtifactName : partitionsArtifactName,
      ...(scaledMaxTurns !== undefined ? { max_turns: scaledMaxTurns } : {}),
    };
  });

  const partitionSummary = {
    schema_version: 1,
    pr_number: prNumber,
    head_sha: headSha,
    tier: plan.tier,
    coverage_mode: plan.coverageMode,
    partition_count: plan.partitions.length,
    deduped_summary: plan.dedupedSummary,
    partitions: plan.partitions.map((p) => ({
      id: p.id,
      partitionId: p.partitionId ?? `p${p.id}`,
      partitionMode: p.partitionMode,
      diffFile: p.diffFile,
      byteLength: p.byteLength,
      fileCount: p.fileCount,
      contentHash: computePartitionContentHash(plan.coverageMode, p),
      requiredFilesReviewed: p.requiredFilesReviewed,
    })),
  };

  if (payload.riskInputOutFile) {
    const outPath = String(payload.riskInputOutFile);
    mkdirSync(path.dirname(outPath), { recursive: true });
    const stages = (
      config as {
        readonly stages?: Readonly<
          Record<
            string,
            {
              readonly skipPaths?: readonly string[];
              readonly escalateOn?: readonly string[];
            }
          >
        >;
      }
    ).stages;
    const specSkipPaths =
      stages?.["spec-verify"]?.skipPaths ?? stages?.specVerify?.skipPaths;
    const mergeRiskEscalateOn = stages?.["merge-risk"]?.escalateOn;
    const hasLinkedIssueCriteria = resolveHasLinkedIssueCriteria(
      payload,
      body,
      linkedIssues,
    );
    writeFileSync(
      outPath,
      JSON.stringify({
        files: plan.riskInputFiles,
        commitsCount,
        filesTruncated: false,
        commitsTruncated,
        ...(Array.isArray(specSkipPaths) && specSkipPaths.length > 0
          ? { skipPaths: specSkipPaths }
          : {}),
        ...(Array.isArray(mergeRiskEscalateOn) && mergeRiskEscalateOn.length > 0
          ? { escalateOn: mergeRiskEscalateOn }
          : {}),
        hasLinkedIssueCriteria,
      }),
      "utf8",
    );
  }

  if (payload.contextOutDir) {
    const ctxDir = String(payload.contextOutDir);
    mkdirSync(ctxDir, { recursive: true });
    writeFileSync(
      path.join(ctxDir, "pr-context.json"),
      JSON.stringify(prContextPayload, null, 2),
      "utf8",
    );
    writeFileSync(
      path.join(ctxDir, "partition-summary.json"),
      JSON.stringify(partitionSummary, null, 2),
      "utf8",
    );
    if (plan.tier === 1 && plan.partitions[0]) {
      writeFileSync(
        path.join(ctxDir, "pr.diff"),
        plan.partitions[0].diffText,
        "utf8",
      );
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
      writeFileSync(
        path.join(pDir, "manifest.json"),
        JSON.stringify(p.manifest, null, 2),
        "utf8",
      );
      writeFileSync(
        path.join(pDir, "pr-context.json"),
        JSON.stringify(prContextPayload, null, 2),
        "utf8",
      );
    }
  }

  const compactPartitionSummary = {
    coverage_mode: plan.coverageMode,
    partitions: plan.partitions.map((p) => ({
      id: p.id,
      partitionId: p.partitionId ?? `p${p.id}`,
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
