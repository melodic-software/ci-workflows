/**
 * Mutation survivor triage preparation, chain verification, and report subcommands.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  buildClassificationChainLink,
  buildMergedExecutionReceipt,
  classifySurvivingMutants,
  type GenerationChainLink,
  type MergedExecutionReceipt,
  type MutantCandidate,
  normalizeAgentSurvivorTriage,
  type PartitionExecutionReceipt,
  renderMutationSummaryReport,
  resolveEffectiveMutationSettings,
  verifyMutationChain,
} from "#automation-core";
import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import {
  collectJsonFiles,
  loadWorkspaceConfig,
  readOptionalPayload,
} from "./shared.ts";

function loadPartitionReceipts(
  payload: Readonly<Record<string, unknown>>,
): PartitionExecutionReceipt[] {
  const files = new Set<string>();
  if (Array.isArray(payload.receiptFiles)) {
    for (const f of payload.receiptFiles) {
      if (typeof f === "string" && existsSync(f)) files.add(f);
    }
  }
  if (
    typeof payload.receiptsDir === "string" &&
    payload.receiptsDir.trim() !== ""
  ) {
    for (const f of collectJsonFiles(payload.receiptsDir.trim(), "receipt-")) {
      files.add(f);
    }
  }
  return [...files]
    .map(
      (filePath) =>
        JSON.parse(readFileSync(filePath, "utf8")) as PartitionExecutionReceipt,
    )
    .sort((a, b) => a.partitionIndex - b.partitionIndex);
}

function readContextExcerpt(
  workspaceDir: string,
  relPath: string,
  targetLine: number,
): string {
  const abs = path.resolve(workspaceDir, relPath);
  const rel = path.relative(workspaceDir, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel) || !existsSync(abs)) {
    return "";
  }
  const lines = readFileSync(abs, "utf8").split(/\r?\n/u);
  const start = Math.max(0, targetLine - 6);
  const end = Math.min(lines.length, targetLine + 5);
  return lines
    .slice(start, end)
    .map((line, i) => `${start + i + 1}: ${line}`)
    .join("\n");
}

function handlePrepareSurvivorTriage(
  ctx: CommandExecutionContext,
): CommandResult {
  const payload = readOptionalPayload(ctx.payloadFile, ctx.payload);
  const receipts = loadPartitionReceipts(payload);
  const allOutcomes = receipts.flatMap((r) => r.outcomes);
  const diffSurvivors = allOutcomes.filter(
    (o) => o.status === "survived" && o.inChangedDiff,
  );

  const enrichedSurvivors = diffSurvivors.slice(0, 40).map((s) => ({
    mutantId: s.mutantId,
    path: s.path,
    line: s.line,
    mutator: s.mutator,
    replacementPreview: s.replacementPreview,
    excerpt: readContextExcerpt(ctx.workspaceDir, s.path, s.line),
  }));

  const contextDoc = {
    schemaVersion: 1,
    mode: "classify-survivors",
    baseSha: typeof payload.baseSha === "string" ? payload.baseSha : "",
    headSha: typeof payload.headSha === "string" ? payload.headSha : "",
    survivors: enrichedSurvivors,
  };

  const contextOutputFile =
    typeof payload.contextOutputFile === "string" &&
    payload.contextOutputFile.trim() !== ""
      ? payload.contextOutputFile
      : path.join(
          ctx.workspaceDir,
          ".automation-context",
          "triage-context.json",
        );
  mkdirSync(path.dirname(contextOutputFile), { recursive: true });
  writeFileSync(contextOutputFile, `${JSON.stringify(contextDoc, null, 2)}\n`);

  return {
    outputs: {
      "diff-survivors-count": String(diffSurvivors.length),
      "context-file": contextOutputFile,
      "result-json": JSON.stringify(contextDoc),
    },
    summaryMarkdown: `Prepared survivor triage context for ${diffSurvivors.length} diff-scoped survivor(s).`,
  };
}

function readAgentTriageOutput(
  payload: Readonly<Record<string, unknown>>,
): ReturnType<typeof normalizeAgentSurvivorTriage> {
  if (
    typeof payload.triageOutputsDir === "string" &&
    payload.triageOutputsDir.trim() !== ""
  ) {
    const files = collectJsonFiles(payload.triageOutputsDir.trim());
    const merged = files.flatMap((file) => {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "mode" in parsed &&
        (parsed as { readonly mode?: unknown }).mode === "generate-mutants"
      ) {
        return [];
      }
      return normalizeAgentSurvivorTriage(parsed);
    });
    if (merged.length > 0) return merged;
  }
  const raw =
    typeof payload.triageOutputFile === "string" &&
    payload.triageOutputFile !== "" &&
    existsSync(payload.triageOutputFile)
      ? (JSON.parse(readFileSync(payload.triageOutputFile, "utf8")) as unknown)
      : payload.triageOutput;
  return normalizeAgentSurvivorTriage(raw);
}

function handleMergeVerifyClassifyMutations(
  ctx: CommandExecutionContext,
): CommandResult {
  const payload = readOptionalPayload(ctx.payloadFile, ctx.payload);
  const { config } = loadWorkspaceConfig(ctx.workspaceDir, ctx.configPath);
  const settings = resolveEffectiveMutationSettings(config);

  const generationPath =
    typeof payload.generationFile === "string" && payload.generationFile !== ""
      ? payload.generationFile
      : path.join(
          ctx.workspaceDir,
          ".automation-context",
          "mutation-partitions",
          "generation-chain.v1.json",
        );
  const genDoc = JSON.parse(readFileSync(generationPath, "utf8")) as {
    readonly generation: GenerationChainLink;
    readonly mutants: readonly MutantCandidate[];
    readonly expectedPartitionIds?: readonly string[] | undefined;
  };

  const partitionReceipts = loadPartitionReceipts(payload);
  const mergeReceipt: MergedExecutionReceipt = buildMergedExecutionReceipt({
    partitionReceipts,
  });
  const agentTriage = readAgentTriageOutput(payload);
  const allOutcomes = partitionReceipts.flatMap((r) => r.outcomes);
  const classification = classifySurvivingMutants({
    outcomes: allOutcomes,
    agentTriage,
    hasCoveringTestCommand:
      Boolean(settings.coveringTestCommand) ||
      settings.partitionRules.some((r) => Boolean(r.coveringTestCommand)),
  });

  const classifiedDigestInput = classification.diffScopedSurvivors.map((s) => ({
    mutantId: s.mutantId,
    disposition: s.disposition,
  }));
  const classificationLink = buildClassificationChainLink({
    mergeDigest: mergeReceipt.chainDigest,
    classifiedSurvivors: classifiedDigestInput,
  });

  const chainCheck = verifyMutationChain({
    generation: genDoc.generation,
    mutants: genDoc.mutants,
    partitionReceipts,
    ...(genDoc.expectedPartitionIds === undefined
      ? {}
      : { expectedPartitionIds: genDoc.expectedPartitionIds }),
    mergeReceipt,
    classification: classificationLink,
    classifiedSurvivors: classifiedDigestInput,
  });

  const { cardMarkdown, stepSummaryMarkdown } = renderMutationSummaryReport({
    classification,
    chainValid: chainCheck.valid,
    chainErrors: chainCheck.errors,
    chainFinalDigest: chainCheck.finalDigest,
    ...(typeof payload.headSha === "string"
      ? { headSha: payload.headSha }
      : {}),
    ...(typeof payload.model === "string" ? { model: payload.model } : {}),
    ...(typeof payload.provider === "string"
      ? { provider: payload.provider }
      : {}),
    ...(typeof payload.harness === "string"
      ? { harness: payload.harness }
      : {}),
    ...(typeof payload.workflowRunUrl === "string"
      ? { workflowRunUrl: payload.workflowRunUrl }
      : {}),
  });

  if (!chainCheck.valid) {
    throw new Error(
      `Mutation chain integrity check failed: ${chainCheck.errors.join("; ")}`,
    );
  }

  const finalReport = {
    chain: chainCheck,
    mergeReceipt,
    classificationLink,
    classification,
  };
  if (
    typeof payload.reportOutputFile === "string" &&
    payload.reportOutputFile.trim() !== ""
  ) {
    mkdirSync(path.dirname(payload.reportOutputFile), { recursive: true });
    writeFileSync(
      payload.reportOutputFile,
      `${JSON.stringify(finalReport, null, 2)}\n`,
    );
  }
  if (
    typeof payload.summaryOutputFile === "string" &&
    payload.summaryOutputFile.trim() !== ""
  ) {
    mkdirSync(path.dirname(payload.summaryOutputFile), { recursive: true });
    writeFileSync(payload.summaryOutputFile, `${cardMarkdown}\n`);
  }

  return {
    outputs: {
      "chain-valid": String(chainCheck.valid),
      "chain-final-digest": chainCheck.finalDigest,
      "total-evaluated": String(classification.totalEvaluated),
      "killed-count": String(classification.killedCount),
      "survived-count": String(classification.survivedCount),
      "diff-survivors-count": String(classification.diffScopedSurvivors.length),
      "actionable-gaps-count": String(classification.actionableGapCount),
      "comment-body": cardMarkdown,
      "has-actionable-gaps": String(classification.actionableGapCount > 0),
      "result-json": JSON.stringify(finalReport),
    },
    summaryMarkdown: stepSummaryMarkdown,
  };
}

export const MUTATION_TRIAGE_COMMANDS: readonly [
  string,
  (ctx: CommandExecutionContext) => CommandResult,
][] = [
  ["prepare-survivor-triage", handlePrepareSurvivorTriage],
  ["merge-verify-classify-mutations", handleMergeVerifyClassifyMutations],
];
