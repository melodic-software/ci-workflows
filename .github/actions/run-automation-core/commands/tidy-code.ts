/**
 * `tidy-code` planning (with D8 advisory clone sensor) and result-evaluation
 * subcommand for `run-automation-core`.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import {
  type CloneSourceFile,
  detectAdvisoryClones,
  evaluateTidyResult,
  isCloneScanEligiblePath,
  planTidyTargets,
  type TidyAreaWatermark,
} from "#automation-core";
import { asRecord } from "./auto-merge-snapshot.ts";
import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import {
  readRawLaneOutput,
  wantsResultEvaluation,
  writeLaneDocuments,
} from "./patch-lane-output.ts";
import { nonBlankString } from "./payload.ts";
import {
  loadPromotableWorkspaceConfig,
  readOptionalPayload,
  safeResolveWithin,
  writePrettyJsonFile,
} from "./shared.ts";
import { toStringArray } from "./work-wip-normalize.ts";

const MAX_SCAN_FILES = 200;
const MAX_FILE_BYTES = 64 * 1024;
const SKIP_DIR_NAMES = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "coverage",
  "fixtures",
]);
function discoverWorkspaceAreas(
  workspaceDir: string,
  excludedAreas: ReadonlySet<string>,
): readonly string[] {
  const areas: string[] = [];
  if (!existsSync(workspaceDir)) return areas;
  for (const entry of readdirSync(workspaceDir, { withFileTypes: true })) {
    if (
      !entry.isDirectory() ||
      entry.name.startsWith(".") ||
      SKIP_DIR_NAMES.has(entry.name)
    ) {
      continue;
    }
    if (entry.name === "packages") {
      const pkgDir = path.join(workspaceDir, "packages");
      for (const pkg of readdirSync(pkgDir, { withFileTypes: true })) {
        if (!pkg.isDirectory()) continue;
        const rel = `packages/${pkg.name}`;
        if (!excludedAreas.has(rel)) areas.push(rel);
      }
      continue;
    }
    if (!excludedAreas.has(entry.name)) {
      areas.push(entry.name);
    }
  }
  return areas.sort();
}

function collectCloneSourceFiles(
  workspaceDir: string,
  targets: readonly string[],
): readonly CloneSourceFile[] {
  const files: CloneSourceFile[] = [];
  const visit = (relPath: string) => {
    if (files.length >= MAX_SCAN_FILES) return;
    let absPath: string;
    try {
      absPath = safeResolveWithin(workspaceDir, relPath);
    } catch {
      return;
    }
    if (!existsSync(absPath)) return;
    const stat = statSync(absPath);
    if (stat.isFile()) {
      const normalized = relPath.replaceAll("\\", "/");
      if (stat.size <= MAX_FILE_BYTES && isCloneScanEligiblePath(normalized)) {
        files.push({
          path: normalized,
          content: readFileSync(absPath, "utf8"),
        });
      }
      return;
    }
    if (stat.isDirectory()) {
      for (const entry of readdirSync(absPath, { withFileTypes: true }).sort(
        (a, b) => a.name.localeCompare(b.name),
      )) {
        if (entry.isDirectory() && SKIP_DIR_NAMES.has(entry.name)) continue;
        const child = path.posix.join(
          relPath.replaceAll("\\", "/"),
          entry.name,
        );
        if (entry.isFile() && !isCloneScanEligiblePath(child)) continue;
        visit(child);
      }
    }
  };
  for (const target of targets) {
    visit(target);
  }
  return files;
}

function normalizeWatermarks(raw: unknown): readonly TidyAreaWatermark[] {
  if (!Array.isArray(raw)) return [];
  const list: TidyAreaWatermark[] = [];
  for (const entry of raw) {
    const rec = asRecord(entry);
    const area = nonBlankString(rec?.area)?.trim();
    if (rec === null || area === undefined) continue;
    list.push({
      area,
      failedStreak:
        typeof rec.failedStreak === "number" &&
        Number.isFinite(rec.failedStreak)
          ? Math.max(0, Math.trunc(rec.failedStreak))
          : 0,
      ...(typeof rec.lastTidyTimestampIso === "string"
        ? { lastTidyTimestampIso: rec.lastTidyTimestampIso }
        : {}),
    });
  }
  return list;
}

function planTidyExecution(
  ctx: CommandExecutionContext,
  payload: Readonly<Record<string, unknown>>,
): CommandResult {
  const { config } = loadPromotableWorkspaceConfig(ctx, payload);
  const stageEnabled = config.stages["code-tidying"]?.enabled ?? true;
  const excludedAreas = new Set(toStringArray(payload.excludedAreas));
  const candidateAreas =
    Array.isArray(payload.candidateAreas) && payload.candidateAreas.length > 0
      ? toStringArray(payload.candidateAreas)
      : discoverWorkspaceAreas(ctx.workspaceDir, excludedAreas);
  const scope = nonBlankString(payload.scope)?.trim();
  const plan = planTidyTargets({
    candidateAreas,
    explicitTargets: toStringArray(payload.targets),
    changedFiles: toStringArray(payload.changedFiles),
    ...(scope !== undefined ? { scope } : {}),
    watermarks: normalizeWatermarks(payload.watermarks),
    hasOpenTidyPr: Boolean(payload.hasOpenTidyPr),
  });
  const shouldRun = stageEnabled && plan.shouldRun;
  const sourceFiles = shouldRun
    ? collectCloneSourceFiles(ctx.workspaceDir, plan.selectedTargets)
    : [];
  const clones = detectAdvisoryClones(sourceFiles);
  const contextFile = nonBlankString(payload.contextFile);
  if (contextFile !== undefined) {
    const contextData = {
      kind: "code-tidying",
      base_branch: String(payload.baseBranch ?? "main"),
      base_sha: String(payload.baseSha ?? ""),
      head_sha: String(payload.headSha ?? ""),
      scope: String(payload.scope ?? "") || null,
      mode: plan.mode,
      targets: plan.selectedTargets,
      advisory_clones: clones.clones.map((c) => ({
        leftFile: c.leftFile,
        leftStartLine: c.leftStartLine,
        leftEndLine: c.leftEndLine,
        rightFile: c.rightFile,
        rightStartLine: c.rightStartLine,
        rightEndLine: c.rightEndLine,
        tokenCount: c.tokenCount,
        advisoryOnly: true,
        summary: c.summary,
      })),
    };
    writePrettyJsonFile(contextFile, contextData);
  }
  return {
    outputs: {
      "result-json": JSON.stringify({ plan, cloneSensor: clones, shouldRun }),
      "tidy-should-run": String(shouldRun),
      "tidy-mode": plan.mode,
      "tidy-targets": JSON.stringify(plan.selectedTargets),
      "advisory-clones-count": String(clones.clones.length),
      "tidy-reason": stageEnabled
        ? plan.reason
        : "Stage code-tidying disabled in configuration",
    },
    summaryMarkdown: "",
  };
}

function evaluateTidyOutput(
  payload: Readonly<Record<string, unknown>>,
): CommandResult {
  const evaluated = evaluateTidyResult({
    rawOutput: readRawLaneOutput(payload),
    hasPatchArtifact: Boolean(payload.hasPatchArtifact),
    ...(typeof payload.headSha === "string" && payload.headSha !== ""
      ? { headSha: payload.headSha }
      : {}),
    ...(typeof payload.baseBranch === "string" && payload.baseBranch !== ""
      ? { baseBranch: payload.baseBranch }
      : {}),
    ...(typeof payload.advisoryCloneCount === "number"
      ? { advisoryCloneCount: payload.advisoryCloneCount }
      : {}),
  });
  writeLaneDocuments(payload, evaluated);
  return {
    outputs: {
      "result-json": JSON.stringify(evaluated),
      outcome: evaluated.status,
      "tidy-should-publish": String(evaluated.shouldPublishPatch),
      "files-tidied-count": String(evaluated.filesTidiedCount),
      "pr-body": evaluated.prBody,
      "comment-body": evaluated.stickyComment,
    },
    summaryMarkdown: evaluated.summaryMarkdown,
  };
}

function handleTidyCode(ctx: CommandExecutionContext): CommandResult {
  const payload = readOptionalPayload(ctx.payloadFile, ctx.payload);
  if (wantsResultEvaluation(payload)) {
    return evaluateTidyOutput(payload);
  }
  return planTidyExecution(ctx, payload);
}

export const TIDY_COMMANDS: readonly [
  string,
  (ctx: CommandExecutionContext) => CommandResult,
][] = [["tidy-code", handleTidyCode]];
