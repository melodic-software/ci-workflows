#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { evaluateMergeRiskPolicy } from "../src/capabilities/merge-risk-policy/policy-matrix.ts";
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
            `${baseRef ?? "origin/main"}...HEAD`,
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
    const policyDecision = evaluateMergeRiskPolicy({
      actor: { isSameRepo: true, authorAssociation: "OWNER" },
      files: result.changedFiles,
      deterministicAssessment: result.assessment,
    });
    const policySummary = `policy: tier=${policyDecision.tier} actor=${policyDecision.actorTrust.level} direction=${policyDecision.changeDirection.direction} blastRadius=${policyDecision.blastRadius.radius}`;
    const output = options.json
      ? JSON.stringify({ ...result, policyDecision }, null, 2)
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
