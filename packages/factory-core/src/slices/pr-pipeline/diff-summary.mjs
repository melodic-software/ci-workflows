/**
 * Pure shard finalizer and Tier-3 `--stat` + sampled-hunk summary builder for `pr-pipeline`.
 * Zero Node builtins, zero I/O.
 */

import { computeDynamicMaxTurns } from "./diff-classify.mjs";
import { truncateUtf8ToBytes, utf8ByteLength } from "./diff-parser.mjs";

export const SHARD_MAX_BYTES = 150 * 1024;
export const SHARD_MAX_FILES = 25;

/**
 * Build a `--stat` + sampled-hunk summary shard (<= SHARD_MAX_BYTES).
 * @param {readonly any[]} files
 */
export function buildStatSampledText(files) {
  const header = "# Risk-Prioritized Summary Shard (stat + sampled hunks)\n\n";
  const statLines = files.map(
    (f) =>
      `- ${f.filename} | +${f.additions} -${f.deletions} | ${f.status} | tier=${f.riskTier} (${f.category})`,
  );
  let text = `${header}## File Stats (${files.length} files)\n${statLines.join("\n")}\n`;
  if (utf8ByteLength(text) > SHARD_MAX_BYTES - 256) {
    const compactHeader = `${header}## File Stats (${files.length} files, compacted)\n`;
    const budget = SHARD_MAX_BYTES - utf8ByteLength(compactHeader) - 128;
    const kept = [];
    let used = 0;
    for (const line of statLines) {
      const b = utf8ByteLength(line) + 1;
      if (used + b > budget) break;
      kept.push(line);
      used += b;
    }
    const omitted = statLines.length - kept.length;
    text = `${compactHeader}${kept.join("\n")}\n${omitted > 0 ? `... and ${omitted} more files (see manifest.json)\n` : ""}`;
    return { text, sampledFiles: /** @type {string[]} */ ([]) };
  }

  const sampledFiles = /** @type {string[]} */ ([]);
  const hunks = ["\n## Sampled Diff Hunks\n"];
  let usedBytes = utf8ByteLength(text) + utf8ByteLength(hunks[0] ?? "");
  for (const f of files) {
    if (!f.patchText || f.category !== "reviewable") continue;
    const sampleBudget = Math.min(4096, SHARD_MAX_BYTES - usedBytes - 64);
    if (sampleBudget < 256) break;
    const sample = truncateUtf8ToBytes(f.patchText, sampleBudget);
    const block = `${sample}${sample.endsWith("\n") ? "" : "\n"}${sample.length < f.patchText.length ? "... [truncated sample]\n" : ""}`;
    const b = utf8ByteLength(block);
    if (usedBytes + b > SHARD_MAX_BYTES) break;
    hunks.push(block);
    usedBytes += b;
    sampledFiles.push(f.filename);
  }
  if (sampledFiles.length > 0) text += hunks.join("");
  return { text, sampledFiles };
}

/**
 * Format a finalized shard object + manifest.json payload.
 * @param {{
 *   readonly index: number;
 *   readonly totalShards: number;
 *   readonly tier: 1 | 2 | 3;
 *   readonly coverageMode: "full" | "sharded" | "risk-prioritized";
 *   readonly shardMode: "full" | "stat-sampled";
 *   readonly diffFile: string;
 *   readonly diffText: string;
 *   readonly filesMeta: readonly any[];
 *   readonly requiredFilesReviewed: readonly string[];
 *   readonly dedupedSummary: any;
 *   readonly prMeta: any;
 * }} params
 */
export function finalizeShard({
  index,
  totalShards,
  tier,
  coverageMode,
  shardMode,
  diffFile,
  diffText,
  filesMeta,
  requiredFilesReviewed,
  dedupedSummary,
  prMeta,
}) {
  const id = String(index).padStart(2, "0");
  const shardId = `shard-${id}`;
  const uniqueFiles = [...new Set(filesMeta.map((f) => f.filename))];
  const maxTurns = computeDynamicMaxTurns(
    shardMode === "stat-sampled"
      ? Math.max(uniqueFiles.length, 15)
      : uniqueFiles.length,
  );
  return {
    id,
    shardId,
    diffFile,
    shardMode,
    diffText,
    byteLength: utf8ByteLength(diffText),
    fileCount: uniqueFiles.length,
    requiredFilesReviewed: [...requiredFilesReviewed],
    maxTurns,
    manifest: {
      schema_version: 1,
      shard_id: shardId,
      shard_index: index,
      shard_total: totalShards,
      tier,
      coverage_mode: coverageMode,
      shard_mode: shardMode,
      diff_file: diffFile,
      pr_number: prMeta.prNumber,
      head_sha: prMeta.headSha,
      base_ref: prMeta.baseRef,
      merge_base: prMeta.mergeBase,
      files: filesMeta,
      required_files_reviewed: requiredFilesReviewed,
      deduped_summary: dedupedSummary,
    },
  };
}
