/**
 * Partition mutation execution subcommand enforcing clean git diff invariants and SHA-256 receipts.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import {
  applyValidatedMutantEdit,
  buildPartitionExecutionReceipt,
  type MutantCandidate,
  type MutantExecutionStatus,
  type MutantOutcomeRecord,
  redactSensitiveTokens,
} from "#automation-core";
import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { readPayload } from "./shared.ts";

interface PartitionSpecFile {
  readonly generationDigest: string;
  readonly partitionIndex: number;
  readonly partitionId: string;
  readonly setupCommand?: string | undefined;
  readonly coveringTestCommand?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly mutants: readonly MutantCandidate[];
}

function isGitDiffQuiet(workspaceDir: string, filePath?: string): boolean {
  const args = ["-C", workspaceDir, "diff", "--quiet", "HEAD"];
  if (filePath !== undefined) {
    args.push("--", filePath);
  }
  const diffRes = spawnSync("git", args, { stdio: "ignore" });
  if (diffRes.status !== 0) {
    return false;
  }
  if (filePath === undefined) {
    const trackedDirty = execFileSync(
      "git",
      ["-C", workspaceDir, "status", "--porcelain", "--untracked-files=no"],
      { encoding: "utf8" },
    ).trim();
    return trackedDirty.length === 0;
  }
  return true;
}

interface ShellCommandResult {
  readonly status: number | null;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly errorMessage: string;
}

const MAX_SETUP_DIAGNOSTIC_CHARS = 2000;

function trimDiagnosticOutput(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length <= MAX_SETUP_DIAGNOSTIC_CHARS) {
    return trimmed;
  }
  return `...[truncated]...\n${trimmed.slice(-MAX_SETUP_DIAGNOSTIC_CHARS)}`;
}

function formatSetupCommandFailure(
  partitionId: string,
  result: ShellCommandResult,
): string {
  const detailParts: string[] = [];
  if (result.timedOut) {
    detailParts.push("timedOut=true");
  }
  if (result.errorMessage !== "") {
    detailParts.push(`error=${redactSensitiveTokens(result.errorMessage)}`);
  }
  const stderr = trimDiagnosticOutput(result.stderr);
  if (stderr !== "") {
    detailParts.push(`stderr:\n${redactSensitiveTokens(stderr)}`);
  }
  const stdout = trimDiagnosticOutput(result.stdout);
  if (stdout !== "") {
    detailParts.push(`stdout:\n${redactSensitiveTokens(stdout)}`);
  }
  const suffix = detailParts.length > 0 ? `\n${detailParts.join("\n")}` : "";
  return `Partition "${partitionId}" setupCommand failed with status ${String(result.status)}${suffix}`;
}

function runShellCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
): ShellCommandResult {
  const { NODE_TEST_CONTEXT: _omitNodeTestContext, ...childEnv } = process.env;
  const res = spawnSync("sh", ["-c", command], {
    cwd,
    env: childEnv,
    timeout: timeoutMs,
    encoding: "utf8",
    stdio: "pipe",
  });
  return {
    status: res.status,
    timedOut:
      res.error !== undefined &&
      "code" in res.error &&
      res.error.code === "ETIMEDOUT",
    stdout: typeof res.stdout === "string" ? res.stdout : "",
    stderr: typeof res.stderr === "string" ? res.stderr : "",
    errorMessage: res.error instanceof Error ? res.error.message : "",
  };
}

function classifyMutantExit(
  exitCode: number | null,
  timedOut: boolean,
): { readonly status: MutantExecutionStatus; readonly exitCode: number } {
  if (timedOut) {
    return { status: "timeout", exitCode: 124 };
  }
  if (exitCode === 0) {
    return { status: "survived", exitCode: 0 };
  }
  return { status: "killed", exitCode: exitCode ?? 1 };
}

function evaluateSingleMutant(
  workspaceDir: string,
  spec: PartitionSpecFile,
  mutant: MutantCandidate,
  timeoutMs: number,
  nowFn: () => number,
): MutantOutcomeRecord {
  const absTarget = path.resolve(workspaceDir, mutant.path);
  const rel = path.relative(workspaceDir, absTarget);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Unsafe mutant path outside workspace: ${mutant.path}`);
  }
  if (!spec.coveringTestCommand || spec.coveringTestCommand.trim() === "") {
    return {
      mutantId: mutant.id,
      path: mutant.path,
      line: mutant.line,
      mutator: mutant.mutator,
      status: "survived",
      exitCode: 0,
      durationMs: 0,
      restored: true,
      inChangedDiff: mutant.inChangedDiff,
      replacementPreview: mutant.newString.slice(0, 80),
    };
  }
  const originalBytes = readFileSync(absTarget, "utf8");
  const edit = applyValidatedMutantEdit(originalBytes, mutant);
  if (!edit.applied) {
    return {
      mutantId: mutant.id,
      path: mutant.path,
      line: mutant.line,
      mutator: mutant.mutator,
      status: "error",
      exitCode: 2,
      durationMs: 0,
      restored: isGitDiffQuiet(workspaceDir, mutant.path),
      inChangedDiff: mutant.inChangedDiff,
      replacementPreview: mutant.newString.slice(0, 80),
    };
  }
  const startedMs = nowFn();
  let runOutcome: {
    readonly status: MutantExecutionStatus;
    readonly exitCode: number;
  } = {
    status: "error",
    exitCode: 1,
  };
  try {
    writeFileSync(absTarget, edit.content, "utf8");
    const testRes = runShellCommand(
      spec.coveringTestCommand,
      workspaceDir,
      timeoutMs,
    );
    runOutcome = classifyMutantExit(testRes.status, testRes.timedOut);
  } finally {
    writeFileSync(absTarget, originalBytes, "utf8");
  }
  const currentBytes = readFileSync(absTarget, "utf8");
  return {
    mutantId: mutant.id,
    path: mutant.path,
    line: mutant.line,
    mutator: mutant.mutator,
    status: runOutcome.status,
    exitCode: runOutcome.exitCode,
    durationMs: Math.max(0, nowFn() - startedMs),
    restored:
      currentBytes === originalBytes &&
      isGitDiffQuiet(workspaceDir, mutant.path),
    inChangedDiff: mutant.inChangedDiff,
    replacementPreview: mutant.newString.slice(0, 80),
  };
}

function handleExecuteMutationPartition(
  ctx: CommandExecutionContext,
): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const specPath =
    typeof payload.partitionSpecFile === "string" &&
    payload.partitionSpecFile.trim() !== ""
      ? payload.partitionSpecFile
      : "";
  if (specPath === "") {
    throw new Error("execute-mutation-partition requires partitionSpecFile");
  }
  const spec = JSON.parse(readFileSync(specPath, "utf8")) as PartitionSpecFile;
  const timeoutMs = Math.max(1000, Math.trunc(spec.timeoutMs ?? 120_000));
  const preRunGitDiffClean = isGitDiffQuiet(ctx.workspaceDir);
  if (!preRunGitDiffClean) {
    throw new Error(
      `Partition "${spec.partitionId}" aborted: workspace failed pre-run git diff --quiet HEAD check.`,
    );
  }
  if (spec.setupCommand && spec.setupCommand.trim() !== "") {
    const setupRes = runShellCommand(
      spec.setupCommand,
      ctx.workspaceDir,
      timeoutMs,
    );
    if (setupRes.status !== 0 || setupRes.timedOut) {
      const failureMessage = formatSetupCommandFailure(
        spec.partitionId,
        setupRes,
      );
      process.stderr.write(`${failureMessage}\n`);
      throw new Error(failureMessage);
    }
  }
  const nowFn = ctx.now ?? (() => Date.now());
  const outcomes = spec.mutants.map((mutant) =>
    evaluateSingleMutant(ctx.workspaceDir, spec, mutant, timeoutMs, nowFn),
  );
  const partitionGitDiffClean = isGitDiffQuiet(ctx.workspaceDir);
  const receipt = buildPartitionExecutionReceipt({
    generationDigest: spec.generationDigest,
    partitionIndex: spec.partitionIndex,
    partitionId: spec.partitionId,
    preRunGitDiffClean,
    partitionGitDiffClean,
    outcomes,
  });
  const receiptFile =
    typeof payload.receiptOutputFile === "string" &&
    payload.receiptOutputFile.trim() !== ""
      ? payload.receiptOutputFile
      : path.join(
          ctx.workspaceDir,
          ".automation-context",
          "mutation-receipts",
          `receipt-${String(spec.partitionIndex).padStart(2, "0")}.v1.json`,
        );
  mkdirSync(path.dirname(receiptFile), { recursive: true });
  writeFileSync(receiptFile, `${JSON.stringify(receipt, null, 2)}\n`);
  if (!partitionGitDiffClean) {
    throw new Error(
      `Partition "${spec.partitionId}" failed post-run git diff --quiet HEAD invariant.`,
    );
  }
  const killedCount = outcomes.filter((o) => o.status === "killed").length;
  const survivedCount = outcomes.filter((o) => o.status === "survived").length;
  return {
    outputs: {
      "partition-receipt-file": receiptFile,
      "partition-chain-digest": receipt.chainDigest,
      "partition-git-diff-clean": String(partitionGitDiffClean),
      "evaluated-count": String(outcomes.length),
      "killed-count": String(killedCount),
      "survived-count": String(survivedCount),
      "result-json": JSON.stringify(receipt),
    },
    summaryMarkdown: `Partition \`${spec.partitionId}\`: evaluated=${outcomes.length}, killed=${killedCount}, survived=${survivedCount}, gitDiffClean=${String(partitionGitDiffClean)} (\`${receipt.chainDigest.slice(0, 12)}\`).`,
  };
}

export const MUTATION_EXEC_COMMANDS: readonly [
  string,
  (ctx: CommandExecutionContext) => CommandResult,
][] = [["execute-mutation-partition", handleExecuteMutationPartition]];
