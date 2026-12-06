/**
 * PR diff selection and sharding subcommands for `run-factory-core`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  MAX_SHARDS,
  mergeRawAndNumstat,
  parseGitDiffNumstat,
  parseGitDiffRaw,
  partitionPrDiff,
  renderStageStepSummary,
  selectPathsForPatchFetch,
  splitUnifiedDiffByFile,
} from "#factory-core";
import { loadWorkspaceConfig, readPayload } from "./shared.mjs";

/** @param {Record<string, any>} ctx */
function handleSelectDiffPaths(ctx) {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const rawText =
    payload.rawFile && existsSync(String(payload.rawFile))
      ? readFileSync(String(payload.rawFile), "utf8")
      : "";
  const numstatText =
    payload.numstatFile && existsSync(String(payload.numstatFile))
      ? readFileSync(String(payload.numstatFile), "utf8")
      : "";
  const merged = mergeRawAndNumstat(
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

/** @param {Record<string, any>} ctx */
function handlePartitionPrDiff(ctx) {
  const { workspaceDir, configPath } = ctx;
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
  const merged = mergeRawAndNumstat(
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
  const commitsCount = Number(payload.commitsCount ?? 1);
  const commitsTruncated = Boolean(payload.commitsTruncated);
  const contextArtifactName = String(
    payload.contextArtifactName ?? `factory-pr-context-${prNumber}`,
  );
  const shardArtifactPrefix = String(
    payload.shardArtifactPrefix ?? `factory-pr-shard-${prNumber}`,
  );

  const { config } = loadWorkspaceConfig(workspaceDir, configPath, {
    promoteStaleVerifiers: Boolean(
      ctx.promoteStaleVerifiers || payload.promoteStaleVerifiers,
    ),
  });
  const codeConfiguredTurns = config.routing.stages["code-review"]?.maxTurns;
  const secConfiguredTurns = config.routing.stages["security-review"]?.maxTurns;

  const plan = partitionPrDiff({
    files: merged,
    patchesByPath,
    prNumber,
    headSha,
    baseRef,
    mergeBase,
    title,
    body,
    requireFullPatches: payload.requireFullPatches !== false,
  });

  const prContextPayload = {
    kind: "pr-pipeline",
    pr_number: prNumber,
    head_sha: headSha,
    base_ref: baseRef,
    merge_base: mergeBase,
    title,
    body,
    coverage_mode: plan.coverageMode,
    tier: plan.tier,
    shard_count: plan.shards.length,
    files: plan.riskInputFiles,
    deduped_summary: plan.dedupedSummary,
    files_truncated: false,
    commits_truncated: commitsTruncated,
  };

  const matrixShards = plan.shards.map((s) => ({
    id: s.id,
    shard_id: s.shardId,
    artifact:
      plan.tier === 1 ? contextArtifactName : `${shardArtifactPrefix}-${s.id}`,
    max_turns: String(s.maxTurns),
    code_max_turns: String(codeConfiguredTurns ?? s.maxTurns),
    sec_max_turns: String(secConfiguredTurns ?? s.maxTurns),
  }));

  const partitionSummary = {
    schema_version: 1,
    pr_number: prNumber,
    head_sha: headSha,
    tier: plan.tier,
    coverage_mode: plan.coverageMode,
    shard_count: plan.shards.length,
    deduped_summary: plan.dedupedSummary,
    shards: plan.shards.map((s) => ({
      id: s.id,
      shardId: s.shardId,
      shardMode: s.shardMode,
      diffFile: s.diffFile,
      byteLength: s.byteLength,
      fileCount: s.fileCount,
      requiredFilesReviewed: s.requiredFilesReviewed,
    })),
  };

  if (payload.riskInputOutFile) {
    const p = String(payload.riskInputOutFile);
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(
      p,
      JSON.stringify({
        files: plan.riskInputFiles,
        commitsCount,
        filesTruncated: false,
        commitsTruncated,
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
    if (plan.tier === 1 && plan.shards[0]) {
      writeFileSync(
        path.join(ctxDir, "pr.diff"),
        plan.shards[0].diffText,
        "utf8",
      );
      writeFileSync(
        path.join(ctxDir, "manifest.json"),
        JSON.stringify(plan.shards[0].manifest, null, 2),
        "utf8",
      );
    }
  }

  /** @type {Record<string, string>} */
  const shardDirOutputs = {};
  for (let i = 1; i <= MAX_SHARDS; i += 1) {
    shardDirOutputs[`shard-${String(i).padStart(2, "0")}-dir`] = "";
  }
  if (plan.tier >= 2 && payload.shardsOutDir) {
    const shardsBase = String(payload.shardsOutDir);
    for (const s of plan.shards) {
      const sDir = path.join(shardsBase, s.id);
      mkdirSync(sDir, { recursive: true });
      writeFileSync(path.join(sDir, s.diffFile), s.diffText, "utf8");
      writeFileSync(
        path.join(sDir, "manifest.json"),
        JSON.stringify(s.manifest, null, 2),
        "utf8",
      );
      writeFileSync(
        path.join(sDir, "pr-context.json"),
        JSON.stringify(prContextPayload, null, 2),
        "utf8",
      );
      shardDirOutputs[`shard-${s.id}-dir`] = sDir;
    }
  }

  const compactPartitionSummary = {
    coverage_mode: plan.coverageMode,
    shards: plan.shards.map((s) => ({
      id: s.id,
      shardId: s.shardId,
      requiredFilesReviewed: [],
    })),
  };

  return {
    outputs: {
      "result-json": JSON.stringify(plan.summary),
      "shard-count": String(plan.shards.length),
      "coverage-mode": plan.coverageMode,
      "shard-matrix": JSON.stringify({ shard: matrixShards }),
      "partition-summary-json": JSON.stringify(compactPartitionSummary),
      ...shardDirOutputs,
    },
    summaryMarkdown: renderStageStepSummary({
      stageId: "diff-partition",
      status: "pass",
      summary: `Partitioned ${plan.summary.reviewableFiles} reviewable file(s) (${plan.summary.totalFiles} total) into ${plan.shards.length} shard(s) [tier=${plan.tier}, coverage=${plan.coverageMode}]`,
      metrics: {
        tier: plan.tier,
        coverageMode: plan.coverageMode,
        shards: plan.shards.length,
        reviewableBytes: plan.summary.totalReviewableBytes,
      },
    }),
  };
}

export const PR_DIFF_COMMANDS = [
  ["select-diff-paths", handleSelectDiffPaths],
  ["partition-pr-diff", handlePartitionPrDiff],
];
