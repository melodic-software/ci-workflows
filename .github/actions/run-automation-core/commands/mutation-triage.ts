import { existsSync, readFileSync } from "node:fs";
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
import { nonBlankString, readCardProvenance, readJsonDocuments, writeTextFile } from "./payload.ts";
import {
  collectJsonFiles,
  loadWorkspaceConfig,
  readOptionalPayload,
  resolveSafeFile,
  writePrettyJsonFile,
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
  const receiptsDir = nonBlankString(payload.receiptsDir)?.trim();
  if (receiptsDir !== undefined) {
    for (const f of collectJsonFiles(receiptsDir, "receipt-")) {
      files.add(f);
    }
  }
  return [...files]
    .map((filePath) => JSON.parse(readFileSync(filePath, "utf8")) as PartitionExecutionReceipt)
    .sort((a, b) => a.partitionIndex - b.partitionIndex);
}

function readContextExcerpt(workspaceDir: string, relPath: string, targetLine: number): string {
  const abs = resolveSafeFile(workspaceDir, relPath);
  if (abs === undefined) return "";
  const lines = readFileSync(abs, "utf8").split(/\r?\n/u);
  const start = Math.max(0, targetLine - 6);
  const end = Math.min(lines.length, targetLine + 5);
  return lines
    .slice(start, end)
    .map((line, i) => `${start + i + 1}: ${line}`)
    .join("\n");
}

const MAX_SURVIVOR_TRIAGE_ITEMS = 40;

function handlePrepareSurvivorTriage(ctx: CommandExecutionContext): CommandResult {
  const payload = readOptionalPayload(ctx.payloadFile, ctx.payload);
  const receipts = loadPartitionReceipts(payload);
  const allOutcomes = receipts.flatMap((r) => r.outcomes);
  const diffSurvivors = allOutcomes.filter((o) => o.status === "survived" && o.inChangedDiff);

  const enrichedSurvivors = diffSurvivors.slice(0, MAX_SURVIVOR_TRIAGE_ITEMS).map((s) => ({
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
    totalDiffSurvivors: diffSurvivors.length,
    survivorsTruncated: diffSurvivors.length > MAX_SURVIVOR_TRIAGE_ITEMS,
    survivors: enrichedSurvivors,
  };

  const contextOutputFile =
    nonBlankString(payload.contextOutputFile) ??
    path.join(ctx.workspaceDir, ".automation-context", "triage-context.json");
  writePrettyJsonFile(contextOutputFile, contextDoc);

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
  const outputsDir = nonBlankString(payload.triageOutputsDir)?.trim();
  if (outputsDir !== undefined) {
    const merged = readJsonDocuments(outputsDir, "generate-mutants").flatMap((doc) =>
      normalizeAgentSurvivorTriage(doc),
    );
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

function handleMergeVerifyClassifyMutations(ctx: CommandExecutionContext): CommandResult {
  const payload = readOptionalPayload(ctx.payloadFile, ctx.payload);
  const { config } = loadWorkspaceConfig(ctx);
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
    ...readCardProvenance(payload),
  });

  if (!chainCheck.valid) {
    throw new Error(`Mutation chain integrity check failed: ${chainCheck.errors.join("; ")}`);
  }

  const finalReport = {
    chain: chainCheck,
    mergeReceipt,
    classificationLink,
    classification,
  };
  const reportFile = nonBlankString(payload.reportOutputFile);
  if (reportFile !== undefined) writePrettyJsonFile(reportFile, finalReport);
  const summaryFile = nonBlankString(payload.summaryOutputFile);
  if (summaryFile !== undefined) {
    writeTextFile(summaryFile, `${cardMarkdown}\n`);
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
