/**
 * Mutation config resolution and partition planning subcommands.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import {
  collectJsonFiles,
  loadWorkspaceConfig,
  readOptionalPayload,
} from "./shared.ts";

function extractChangedFilesAndLines(
  workspaceDir: string,
  baseSha: string,
  headSha: string,
  payload: Readonly<Record<string, unknown>>,
): { readonly files: readonly string[]; readonly diffExcerpt: string } {
  if (Array.isArray(payload.changedFiles)) {
    const files = payload.changedFiles.filter(
      (f): f is string => typeof f === "string" && f.trim() !== "",
    );
    const diffExcerpt =
      typeof payload.diffText === "string" ? payload.diffText : "";
    return { files, diffExcerpt };
  }
  const rangeArgs =
    baseSha && headSha ? [`${baseSha}..${headSha}`] : ["HEAD~1..HEAD"];
  try {
    const namesRaw = execFileSync(
      "git",
      [
        "-C",
        workspaceDir,
        "diff",
        "--name-only",
        "--diff-filter=AM",
        ...rangeArgs,
      ],
      { encoding: "utf8" },
    );
    const files = namesRaw
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean);
    const diffExcerpt = execFileSync(
      "git",
      ["-C", workspaceDir, "diff", "--unified=1", "--no-color", ...rangeArgs],
      { encoding: "utf8", maxBuffer: 2 * 1024 * 1024 },
    ).slice(0, 48_000);
    return { files, diffExcerpt };
  } catch {
    return { files: [], diffExcerpt: "" };
  }
}

function handleResolveMutationConfig(
  ctx: CommandExecutionContext,
): CommandResult {
  const payload = readOptionalPayload(ctx.payloadFile, ctx.payload);
  const { config } = loadWorkspaceConfig(ctx.workspaceDir, ctx.configPath);
  const settings = resolveEffectiveMutationSettings(config);
  const baseSha = typeof payload.baseSha === "string" ? payload.baseSha : "";
  const headSha = typeof payload.headSha === "string" ? payload.headSha : "";
  const diff = extractChangedFilesAndLines(
    ctx.workspaceDir,
    baseSha,
    headSha,
    payload,
  );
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
  };

  const contextFile =
    typeof payload.contextOutputFile === "string" &&
    payload.contextOutputFile.trim() !== ""
      ? payload.contextOutputFile
      : path.join(
          ctx.workspaceDir,
          ".automation-context",
          "mutation-context.json",
        );
  mkdirSync(path.dirname(contextFile), { recursive: true });
  writeFileSync(contextFile, `${JSON.stringify(contextDoc, null, 2)}\n`);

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

function listTrackedFiles(workspaceDir: string): ReadonlySet<string> {
  const stdout = execFileSync("git", ["-C", workspaceDir, "ls-files"], {
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });
  return new Set(
    stdout
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean),
  );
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
    const absPath = path.resolve(workspaceDir, cleanPath);
    const rel = path.relative(workspaceDir, absPath);
    if (rel.startsWith("..") || path.isAbsolute(rel) || !existsSync(absPath)) {
      continue;
    }
    contents[cleanPath] = readFileSync(absPath, "utf8");
  }
  return contents;
}

function readGeneratedMutantsInput(
  payload: Readonly<Record<string, unknown>>,
): ReturnType<typeof normalizeRawMutantCandidates> {
  if (
    typeof payload.structuredOutputsDir === "string" &&
    payload.structuredOutputsDir.trim() !== ""
  ) {
    const mutants: MutantCandidate[] = [];
    const harnessProblems: string[] = [];
    for (const file of collectJsonFiles(payload.structuredOutputsDir.trim())) {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "mode" in parsed &&
        (parsed as { readonly mode?: unknown }).mode === "classify-survivors"
      ) {
        continue;
      }
      const normalized = normalizeRawMutantCandidates(parsed);
      mutants.push(...normalized.mutants);
      harnessProblems.push(...normalized.harnessProblems);
    }
    return { mutants, harnessProblems };
  }
  const rawGenerated =
    typeof payload.structuredOutputFile === "string" &&
    payload.structuredOutputFile !== "" &&
    existsSync(payload.structuredOutputFile)
      ? (JSON.parse(
          readFileSync(payload.structuredOutputFile, "utf8"),
        ) as unknown)
      : (payload.generatedOutput ?? payload);
  return normalizeRawMutantCandidates(rawGenerated);
}

function handleBuildMutationPartitions(
  ctx: CommandExecutionContext,
): CommandResult {
  const payload = readOptionalPayload(ctx.payloadFile, ctx.payload);
  const { config } = loadWorkspaceConfig(ctx.workspaceDir, ctx.configPath);
  const settings = resolveEffectiveMutationSettings(config);
  const baseSha = typeof payload.baseSha === "string" ? payload.baseSha : "";
  const headSha = typeof payload.headSha === "string" ? payload.headSha : "";

  const normalized = readGeneratedMutantsInput(payload);
  const trackedFiles = Array.isArray(payload.trackedFiles)
    ? new Set(
        payload.trackedFiles.filter((f): f is string => typeof f === "string"),
      )
    : listTrackedFiles(ctx.workspaceDir);
  const fileContents =
    payload.fileContents &&
    typeof payload.fileContents === "object" &&
    !Array.isArray(payload.fileContents)
      ? (payload.fileContents as Readonly<Record<string, string>>)
      : loadCandidateFileContents(
          ctx.workspaceDir,
          normalized.mutants,
          trackedFiles,
        );

  const validMutants: MutantCandidate[] = [];
  const seenValidIds = new Set<string>();
  const rejectedMutants: { readonly id: string; readonly reason: string }[] =
    [];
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
    typeof payload.partitionsDir === "string" &&
    payload.partitionsDir.trim() !== ""
      ? payload.partitionsDir
      : path.join(
          ctx.workspaceDir,
          ".automation-context",
          "mutation-partitions",
        );
  mkdirSync(partitionsDir, { recursive: true });
  writeFileSync(
    path.join(partitionsDir, "generation-chain.v1.json"),
    `${JSON.stringify({ generation, mutants: scheduledMutants, rejectedMutants, expectedPartitionIds }, null, 2)}\n`,
  );

  const matrixItems = partitions.map((part) => {
    const specFile = path.join(
      partitionsDir,
      `partition-${String(part.partitionIndex).padStart(2, "0")}.v1.json`,
    );
    writeFileSync(
      specFile,
      `${JSON.stringify(
        {
          generationDigest: generation.chainDigest,
          timeoutMs: settings.timeoutMs,
          ...part,
        },
        null,
        2,
      )}\n`,
    );
    return {
      index: part.partitionIndex,
      id: part.partitionId,
      mutant_count: part.mutants.length,
      spec_file: path.basename(specFile),
    };
  });

  const matrix = { partition: matrixItems };
  return {
    outputs: {
      "generation-digest": generation.chainDigest,
      "valid-mutant-count": String(scheduledMutants.length),
      "rejected-mutant-count": String(rejectedMutants.length),
      "partition-count": String(partitions.length),
      "partition-matrix": JSON.stringify(matrix),
      "partitions-dir": partitionsDir,
      "harness-problems": String(normalized.harnessProblems.length),
      "result-json": JSON.stringify({
        generation,
        partitions: matrixItems,
        rejectedMutants,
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
