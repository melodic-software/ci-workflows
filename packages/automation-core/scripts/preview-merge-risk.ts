#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { evaluateMergeRiskPolicy } from "../src/capabilities/merge-risk-policy/policy-matrix.ts";
import type { DiffHunkSample } from "../src/capabilities/merge-risk-policy/types.ts";
import {
  formatMergeRiskPreviewText,
  PREVIEW_EXIT_ERROR,
  PREVIEW_EXIT_HOLD,
  PREVIEW_EXIT_OK,
  PREVIEW_MERGE_RISK_USAGE,
  type PreviewMergeRiskAdapters,
  parsePreviewMergeRiskArgs,
  runPreviewMergeRisk,
} from "../src/capabilities/pull-request-review/preview-merge-risk.ts";

const MAX_GIT_DIFF_BUFFER_BYTES = 16 * 1024 * 1024;

function validateBaseRef(baseRef: string): string {
  const trimmed = baseRef.trim();
  if (trimmed === "" || trimmed.startsWith("-")) {
    throw new Error(
      `Invalid --base ref "${baseRef}": must be non-empty and must not start with "-"`,
    );
  }
  return trimmed;
}

function recordDiffContentLine(
  entry: { addedLines: string[]; removedLines: string[] } | undefined,
  line: string,
): void {
  if (!entry || line.startsWith("+++ ") || line.startsWith("--- ") || line.startsWith("@@ ")) {
    return;
  }
  if (line.startsWith("+")) {
    entry.addedLines.push(line.slice(1));
  } else if (line.startsWith("-")) {
    entry.removedLines.push(line.slice(1));
  }
}

function resolveEntryForFile(
  byFile: Map<string, { addedLines: string[]; removedLines: string[] }>,
  filename: string,
): { addedLines: string[]; removedLines: string[] } {
  const existing = byFile.get(filename);
  if (existing) return existing;
  const created = { addedLines: [], removedLines: [] };
  byFile.set(filename, created);
  return created;
}

function parseUnifiedDiffHunks(diffText: string): readonly DiffHunkSample[] {
  const byFile = new Map<string, { addedLines: string[]; removedLines: string[] }>();
  let currentEntry: { addedLines: string[]; removedLines: string[] } | undefined;
  let oldPath = "";
  for (const line of diffText.split(/\r?\n/u)) {
    if (line.startsWith("diff --git ")) {
      currentEntry = undefined;
      oldPath = "";
      continue;
    }
    if (line.startsWith("--- a/")) {
      oldPath = line.slice(6);
      continue;
    }
    if (line.startsWith("+++ b/")) {
      currentEntry = resolveEntryForFile(byFile, line.slice(6));
      continue;
    }
    if (line === "+++ /dev/null" && oldPath !== "") {
      currentEntry = resolveEntryForFile(byFile, oldPath);
      continue;
    }
    recordDiffContentLine(currentEntry, line);
  }
  return Object.freeze(
    [...byFile.entries()].map(([filename, data]) =>
      Object.freeze({
        filename,
        addedLines: Object.freeze(data.addedLines),
        removedLines: Object.freeze(data.removedLines),
      }),
    ),
  );
}

function readGitPatchHunks(params: {
  readonly repoDir: string;
  readonly baseRef?: string | undefined;
  readonly staged: boolean;
}): readonly DiffHunkSample[] | undefined {
  const args = params.staged
    ? [
        "diff",
        "--cached",
        "--no-ext-diff",
        "--no-color",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        "-U0",
      ]
    : [
        "diff",
        "--no-ext-diff",
        "--no-color",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        "-U0",
        "--end-of-options",
        `${validateBaseRef(params.baseRef ?? "origin/main")}...HEAD`,
      ];
  const patch = execFileSync("git", args, {
    cwd: params.repoDir,
    encoding: "utf8",
    maxBuffer: MAX_GIT_DIFF_BUFFER_BYTES,
  });
  const parsed = parseUnifiedDiffHunks(patch);
  if (patch.trim() !== "" && parsed.length === 0) {
    return undefined;
  }
  return parsed;
}

function createDefaultAdapters(): PreviewMergeRiskAdapters {
  return {
    readGitDiffZ({ repoDir, baseRef, staged }) {
      const args = staged
        ? ["diff", "--cached", "--no-ext-diff", "-M", "--raw", "--numstat", "-z"]
        : [
            "diff",
            "--no-ext-diff",
            "-M",
            "--raw",
            "--numstat",
            "-z",
            "--end-of-options",
            `${validateBaseRef(baseRef ?? "origin/main")}...HEAD`,
          ];
      return execFileSync("git", args, {
        cwd: repoDir,
        encoding: "utf8",
        maxBuffer: MAX_GIT_DIFF_BUFFER_BYTES,
      });
    },
    readTextFile(filePath) {
      if (!existsSync(filePath)) return null;
      return readFileSync(filePath, "utf8");
    },
    joinPath: (...segments) => path.join(...segments),
  };
}

export function main(
  argv: readonly string[] = process.argv.slice(2),
  cwd: string = process.cwd(),
): number {
  try {
    const options = parsePreviewMergeRiskArgs(argv, cwd);
    if (options.help) {
      process.stdout.write(`${PREVIEW_MERGE_RISK_USAGE}\n`);
      return PREVIEW_EXIT_OK;
    }
    const result = runPreviewMergeRisk(options, createDefaultAdapters());
    const hunks =
      result.mode === "files"
        ? undefined
        : readGitPatchHunks({
            repoDir: options.repoDir,
            baseRef: result.baseRef,
            staged: result.mode === "staged",
          });
    const policyDecision = evaluateMergeRiskPolicy({
      actor: { isSameRepo: true, authorAssociation: "OWNER" },
      files: result.changedFiles,
      ...(hunks === undefined ? {} : { hunks }),
      deterministicAssessment: result.assessment,
    });
    const directionNote =
      result.mode === "files"
        ? `${policyDecision.changeDirection.direction} (files-only; partial)`
        : policyDecision.changeDirection.direction;
    const policySummary = `policy: tier=${policyDecision.tier} actor=${policyDecision.actorTrust.level}(assumed) direction=${directionNote} blastRadius=${policyDecision.blastRadius.radius}`;
    const output = options.json
      ? JSON.stringify(
          {
            ...result,
            policyDecision,
            policyPartial: result.mode === "files",
            assumedActor: "trusted-owner",
          },
          null,
          2,
        )
      : formatMergeRiskPreviewText(result, policySummary);
    process.stdout.write(`${output}\n`);
    return options.failOnHold && result.willHold ? PREVIEW_EXIT_HOLD : PREVIEW_EXIT_OK;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`preview-merge-risk: ${message}\n`);
    return PREVIEW_EXIT_ERROR;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main();
}
