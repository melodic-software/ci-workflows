import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  buildGenerationChainLink,
  isPathEligibleForMutation,
  type MutantCandidate,
  normalizeRawMutantCandidates,
  partitionMutantCandidates,
  resolveEffectiveMutationSettings,
  validateMutantCandidate,
} from "#automation-core";
import { sanitizeTelemetryHarnessProblems } from "#automation-core/telemetry";

import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { nonBlankString, readJsonDocuments } from "./payload.ts";
import {
  loadWorkspaceConfig,
  readOptionalPayload,
  resolveSafeFile,
  writePrettyJsonFile,
} from "./shared.ts";

function readGit(workspaceDir: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", workspaceDir, ...args], {
    encoding: "utf8",
    maxBuffer: Number.POSITIVE_INFINITY,
  });
}

function listGitPaths(workspaceDir: string, args: readonly string[]): readonly string[] {
  return readGit(workspaceDir, args).split("\0").filter(Boolean);
}

const MAX_MUTATION_DIFF_BYTES = 48_000;

function extractChangedFilesAndLines(
  workspaceDir: string,
  baseSha: string,
  headSha: string,
  payload: Readonly<Record<string, unknown>>,
): {
  readonly files: readonly string[];
  readonly diffExcerpt: string;
  readonly totalDiffBytes: number;
  readonly diffTruncated: boolean;
} {
  if (Array.isArray(payload.changedFiles)) {
    const files = payload.changedFiles.filter(
      (f): f is string => typeof f === "string" && f.trim() !== "",
    );
    const diffText = typeof payload.diffText === "string" ? payload.diffText : "";
    const diffExcerpt = diffText.slice(0, MAX_MUTATION_DIFF_BYTES);
    return {
      files,
      diffExcerpt,
      totalDiffBytes: Buffer.byteLength(diffText, "utf8"),
      diffTruncated: diffText.length > MAX_MUTATION_DIFF_BYTES,
    };
  }
  const rangeArgs = baseSha && headSha ? [`${baseSha}..${headSha}`] : ["HEAD~1..HEAD"];
  const files = listGitPaths(workspaceDir, [
    "diff",
    "--name-only",
    "--diff-filter=AM",
    "-z",
    ...rangeArgs,
  ]);
  const diff = readGit(workspaceDir, ["diff", "--unified=1", "--no-color", ...rangeArgs]);
  return {
    files,
    diffExcerpt: diff.slice(0, MAX_MUTATION_DIFF_BYTES),
    totalDiffBytes: Buffer.byteLength(diff, "utf8"),
    diffTruncated: diff.length > MAX_MUTATION_DIFF_BYTES,
  };
}

function handleResolveMutationConfig(ctx: CommandExecutionContext): CommandResult {
  const payload = readOptionalPayload(ctx.payloadFile, ctx.payload);
  const { config } = loadWorkspaceConfig(ctx);
  const settings = resolveEffectiveMutationSettings(config);
  const baseSha = typeof payload.baseSha === "string" ? payload.baseSha : "";
  const headSha = typeof payload.headSha === "string" ? payload.headSha : "";
  const diff = extractChangedFilesAndLines(ctx.workspaceDir, baseSha, headSha, payload);
  const eligibleFiles = diff.files.filter((filePath) =>
    isPathEligibleForMutation(filePath, settings),
  );

  const contextDoc = {
    schemaVersion: 1,
    mode: "generate-mutants",
    baseSha,
    headSha,
    setupCommand: settings.setupCommand ?? "",
    coveringTestCommand: settings.coveringTestCommand ?? "",
    excludePaths: settings.excludePaths,
    maxMutants: settings.maxMutants,
    changedFiles: eligibleFiles,
    diffExcerpt: diff.diffExcerpt,
    totalDiffBytes: diff.totalDiffBytes,
    diffTruncated: diff.diffTruncated,
  };

  const contextFile =
    nonBlankString(payload.contextOutputFile) ??
    path.join(ctx.workspaceDir, ".automation-context", "mutation-context.json");
  writePrettyJsonFile(contextFile, contextDoc);

  return {
    outputs: {
      "mutation-setup-command": settings.setupCommand ?? "",
      "mutation-covering-command": settings.coveringTestCommand ?? "",
      "eligible-file-count": String(eligibleFiles.length),
      "mutation-has-gate": "false",
      "context-file": contextFile,
      "result-json": JSON.stringify(contextDoc),
    },
    summaryMarkdown: `Mutation scope resolved: ${eligibleFiles.length} eligible changed file(s), zero % gate enforced.`,
  };
}

function loadCandidateFileContents(
  workspaceDir: string,
  mutants: readonly MutantCandidate[],
  trackedFiles: ReadonlySet<string>,
): Readonly<Record<string, string>> {
  const contents: Record<string, string> = {};
  for (const mutant of mutants) {
    const cleanPath = mutant.path.replaceAll("\\", "/").replace(/^\.\//u, "");
    if (!trackedFiles.has(cleanPath) || cleanPath in contents) {
      continue;
    }
    const absPath = resolveSafeFile(workspaceDir, cleanPath);
    if (absPath === undefined) continue;
    contents[cleanPath] = readFileSync(absPath, "utf8");
  }
  return contents;
}

function readGeneratedMutantsInput(
  payload: Readonly<Record<string, unknown>>,
): ReturnType<typeof normalizeRawMutantCandidates> {
  const outputsDir = nonBlankString(payload.structuredOutputsDir)?.trim();
  if (outputsDir !== undefined) {
    const mutants: MutantCandidate[] = [];
    const harnessProblems: string[] = [];
    for (const doc of readJsonDocuments(outputsDir, "classify-survivors")) {
      const normalized = normalizeRawMutantCandidates(doc);
      mutants.push(...normalized.mutants);
      harnessProblems.push(...normalized.harnessProblems);
    }
    return { mutants, harnessProblems };
  }
  const rawGenerated =
    typeof payload.structuredOutputFile === "string" &&
    payload.structuredOutputFile !== "" &&
    existsSync(payload.structuredOutputFile)
      ? (JSON.parse(readFileSync(payload.structuredOutputFile, "utf8")) as unknown)
      : (payload.generatedOutput ?? payload);
  return normalizeRawMutantCandidates(rawGenerated);
}

function readMutationWorkspace(
  payload: Readonly<Record<string, unknown>>,
  workspaceDir: string,
  mutants: readonly MutantCandidate[],
) {
  const trackedFiles = Array.isArray(payload.trackedFiles)
    ? new Set(payload.trackedFiles.filter((f): f is string => typeof f === "string"))
    : new Set(listGitPaths(workspaceDir, ["ls-files", "-z"]));
  const fileContents =
    payload.fileContents &&
    typeof payload.fileContents === "object" &&
    !Array.isArray(payload.fileContents)
      ? (payload.fileContents as Readonly<Record<string, string>>)
      : loadCandidateFileContents(workspaceDir, mutants, trackedFiles);

  return { trackedFiles, fileContents };
}

function handleBuildMutationPartitions(ctx: CommandExecutionContext): CommandResult {
  const payload = readOptionalPayload(ctx.payloadFile, ctx.payload);
  const { config } = loadWorkspaceConfig(ctx);
  const settings = resolveEffectiveMutationSettings(config);
  const baseSha = typeof payload.baseSha === "string" ? payload.baseSha : "";
  const headSha = typeof payload.headSha === "string" ? payload.headSha : "";

  const normalized = readGeneratedMutantsInput(payload);
  const { trackedFiles, fileContents } = readMutationWorkspace(
    payload,
    ctx.workspaceDir,
    normalized.mutants,
  );
  const validMutants: MutantCandidate[] = [];
  const seenValidIds = new Set<string>();
  const rejectedMutants: { readonly id: string; readonly reason: string }[] = [];
  for (const candidate of normalized.mutants) {
    if (seenValidIds.has(candidate.id)) {
      rejectedMutants.push({
        id: candidate.id,
        reason: `Duplicate mutant id "${candidate.id}"`,
      });
      continue;
    }
    const check = validateMutantCandidate(candidate, {
      trackedFiles,
      fileContents,
      settings,
    });
    if (check.valid) {
      seenValidIds.add(candidate.id);
      validMutants.push(candidate);
    } else {
      rejectedMutants.push({
        id: candidate.id,
        reason: check.reason ?? "validation-failed",
      });
    }
  }

  const partitions = partitionMutantCandidates(validMutants, settings);
  const scheduledMutants = partitions.flatMap((part) => part.mutants);
  const scheduledSet = new Set<MutantCandidate>(scheduledMutants);
  for (const candidate of validMutants) {
    if (!scheduledSet.has(candidate)) {
      rejectedMutants.push({
        id: candidate.id,
        reason: `Dropped by execution budget for "${candidate.path}"`,
      });
    }
  }

  const generation = buildGenerationChainLink({
    baseSha,
    headSha,
    mutants: scheduledMutants,
  });
  const expectedPartitionIds = partitions.map((part) => part.partitionId);
  const partitionsDir =
    nonBlankString(payload.partitionsDir) ??
    path.join(ctx.workspaceDir, ".automation-context", "mutation-partitions");
  writePrettyJsonFile(path.join(partitionsDir, "generation-chain.v1.json"), {
    generation,
    mutants: scheduledMutants,
    rejectedMutants,
    expectedPartitionIds,
  });

  const matrixItems = partitions.map((part) => {
    const specFile = path.join(
      partitionsDir,
      `partition-${String(part.partitionIndex).padStart(2, "0")}.v1.json`,
    );
    writePrettyJsonFile(specFile, {
      generationDigest: generation.chainDigest,
      timeoutMs: settings.timeoutMs,
      ...part,
    });
    return {
      index: part.partitionIndex,
      id: part.partitionId,
      mutant_count: part.mutants.length,
      spec_file: path.basename(specFile),
    };
  });

  const matrix = { partition: matrixItems };
  const telemetryProblems = sanitizeTelemetryHarnessProblems(normalized.harnessProblems) ?? [];
  return {
    outputs: {
      "generation-digest": generation.chainDigest,
      "valid-mutant-count": String(scheduledMutants.length),
      "rejected-mutant-count": String(rejectedMutants.length),
      "partition-count": String(partitions.length),
      "partition-matrix": JSON.stringify(matrix),
      "partitions-dir": partitionsDir,
      "harness-problems": String(normalized.harnessProblems.length),
      "harness-problems-json":
        telemetryProblems.length === 0 ? "" : JSON.stringify(telemetryProblems),
      "result-json": JSON.stringify({
        generation,
        partitions: matrixItems,
        rejectedMutants,
        harnessProblems: normalized.harnessProblems,
      }),
    },
    summaryMarkdown: `Planned ${partitions.length} mutation partition(s) covering ${scheduledMutants.length} scheduled mutant(s) (generation digest \`${generation.chainDigest.slice(0, 12)}\`).`,
  };
}

export const MUTATION_PLAN_COMMANDS: readonly [
  string,
  (ctx: CommandExecutionContext) => CommandResult,
][] = [
  ["resolve-mutation-config", handleResolveMutationConfig],
  ["build-mutation-partitions", handleBuildMutationPartitions],
];
