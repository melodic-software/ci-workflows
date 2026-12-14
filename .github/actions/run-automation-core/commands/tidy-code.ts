/**
 * `tidy-code` planning (with D8 advisory clone sensor) and result-evaluation
 * subcommand for `run-automation-core`.
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import {
  type CloneSourceFile,
  detectAdvisoryClones,
  evaluateTidyResult,
  isCloneScanEligiblePath,
  planTidyTargets,
  type TidyAreaWatermark,
} from "#automation-core";
import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import {
  loadWorkspaceConfig,
  readOptionalPayload,
  safeResolveWithin,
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
        visit(path.posix.join(relPath.replaceAll("\\", "/"), entry.name));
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
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    if (typeof rec.area !== "string" || rec.area.trim() === "") continue;
    list.push({
      area: rec.area.trim(),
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
  const { config } = loadWorkspaceConfig(ctx.workspaceDir, ctx.configPath, {
    promoteStaleVerifiers: Boolean(
      ctx.promoteStaleVerifiers || payload.promoteStaleVerifiers,
    ),
  });
  const stageEnabled = config.stages["code-tidying"]?.enabled ?? true;
  const excludedAreas = new Set(toStringArray(payload.excludedAreas));
  const candidateAreas =
    Array.isArray(payload.candidateAreas) && payload.candidateAreas.length > 0
      ? toStringArray(payload.candidateAreas)
      : discoverWorkspaceAreas(ctx.workspaceDir, excludedAreas);
  const plan = planTidyTargets({
    candidateAreas,
    explicitTargets: toStringArray(payload.targets),
    changedFiles: toStringArray(payload.changedFiles),
    ...(typeof payload.scope === "string" && payload.scope.trim() !== ""
      ? { scope: payload.scope.trim() }
      : {}),
    watermarks: normalizeWatermarks(payload.watermarks),
    hasOpenTidyPr: Boolean(payload.hasOpenTidyPr),
  });
  const shouldRun = stageEnabled && plan.shouldRun;
  const sourceFiles = shouldRun
    ? collectCloneSourceFiles(ctx.workspaceDir, plan.selectedTargets)
    : [];
  const clones = detectAdvisoryClones(sourceFiles);
  if (
    typeof payload.contextFile === "string" &&
    payload.contextFile.trim() !== ""
  ) {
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
    mkdirSync(path.dirname(payload.contextFile), { recursive: true });
    writeFileSync(
      payload.contextFile,
      `${JSON.stringify(contextData, null, 2)}\n`,
      "utf8",
    );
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
  const outFile =
    typeof payload.structuredOutputFile === "string"
      ? payload.structuredOutputFile.trim()
      : "";
  let rawOutput: unknown = payload.rawOutput;
  if (rawOutput === undefined && outFile !== "" && existsSync(outFile)) {
    rawOutput = JSON.parse(readFileSync(outFile, "utf8")) as unknown;
  }
  const evaluated = evaluateTidyResult({
    rawOutput,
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
  if (
    typeof payload.prBodyFile === "string" &&
    payload.prBodyFile.trim() !== "" &&
    evaluated.prBody !== ""
  ) {
    mkdirSync(path.dirname(payload.prBodyFile), { recursive: true });
    writeFileSync(payload.prBodyFile, evaluated.prBody, "utf8");
  }
  if (
    typeof payload.stickyCommentFile === "string" &&
    payload.stickyCommentFile.trim() !== ""
  ) {
    mkdirSync(path.dirname(payload.stickyCommentFile), { recursive: true });
    writeFileSync(payload.stickyCommentFile, evaluated.stickyComment, "utf8");
  }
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
  const mode = String(payload.mode ?? "").trim();
  const hasOutput =
    payload.rawOutput !== undefined ||
    (typeof payload.structuredOutputFile === "string" &&
      payload.structuredOutputFile.trim() !== "");
  if (mode === "evaluate-result" || (mode === "" && hasOutput)) {
    return evaluateTidyOutput(payload);
  }
  return planTidyExecution(ctx, payload);
}

export const TIDY_COMMANDS: readonly [
  string,
  (ctx: CommandExecutionContext) => CommandResult,
][] = [["tidy-code", handleTidyCode]];
