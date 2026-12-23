/**
 * Exploration and research investigation subcommands for `run-automation-core`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  asWorkItemId,
  evaluateDeterministicExistingFixPrecheck,
  type InvestigationPhaseId,
  type MergedCommitRef,
  planInvestigationCompensation,
  renderInvestigationComment,
  renderStageStepSummary,
} from "#automation-core";
import { asRecord } from "./auto-merge-snapshot.ts";
import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { readPayload } from "./shared.ts";

function toStringArray(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === "string" && v !== "");
}

function normalizeCommits(raw: unknown): readonly MergedCommitRef[] {
  if (!Array.isArray(raw)) return [];
  const commits: MergedCommitRef[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    commits.push({
      sha: String(rec.sha ?? ""),
      message: String(rec.message ?? ""),
      changedPaths: toStringArray(rec.changedPaths),
    });
  }
  return commits;
}

function handleEvaluateExistingFixPrecheck(
  ctx: CommandExecutionContext,
): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const workItemId = asWorkItemId(
    String(payload.workItemId ?? payload.issueNumber ?? "item-0"),
  );
  const result = evaluateDeterministicExistingFixPrecheck({
    workItemId,
    candidatePaths: toStringArray(payload.candidatePaths ?? payload.targets),
    recentDefaultBranchCommits: normalizeCommits(
      payload.recentDefaultBranchCommits ?? payload.recentCommits,
    ),
  });
  return {
    outputs: {
      "result-json": JSON.stringify(result),
      "existing-fix-pivot": String(
        result.status === "candidate-existing-fix" &&
          !result.requiresVerificationRun,
      ),
      "existing-fix-mode": result.status,
      "existing-fix-evidence": result.matchingCommits
        .map((c) => c.sha)
        .join(","),
    },
    summaryMarkdown: "",
  };
}

function readStageInvestigationFiles(
  stageDir: unknown,
  explicitFiles: unknown,
): readonly { readonly fileName: string; readonly content: string }[] {
  if (Array.isArray(explicitFiles)) {
    return explicitFiles
      .filter(
        (f): f is { fileName: string; content?: unknown } =>
          f !== null &&
          typeof f === "object" &&
          typeof (f as { fileName?: unknown }).fileName === "string",
      )
      .map((f) => ({
        fileName: f.fileName,
        content: String(f.content ?? ""),
      }));
  }
  const files: { fileName: string; content: string }[] = [];
  if (typeof stageDir === "string" && stageDir.trim() !== "") {
    for (const fileName of ["explore.md", "research.md"]) {
      const fullPath = path.join(stageDir, fileName);
      if (existsSync(fullPath)) {
        files.push({ fileName, content: readFileSync(fullPath, "utf8") });
      }
    }
  }
  return files;
}

const MAX_LISTED_FILES = 20;

/** The report's own summary and file list. The implementing agent sees these, not the report. */
function describeInvestigationFile(
  file: { readonly fileName: string; readonly content: string },
  summaries: unknown,
): readonly string[] {
  const entry = asRecord(asRecord(summaries)?.[file.fileName]);
  const summary =
    typeof entry?.summary === "string" ? entry.summary.trim() : "";
  const affected = toStringArray(entry?.affectedFiles);
  const more = affected.length - MAX_LISTED_FILES;
  return [
    `${file.fileName}: ${summary || file.content.slice(0, 120)}`,
    ...(affected.length > 0
      ? [
          `${file.fileName} affected files: ${affected.slice(0, MAX_LISTED_FILES).join(", ")}${more > 0 ? `, and ${more} more` : ""}`,
        ]
      : []),
  ];
}

function handleRenderInvestigationComment(
  ctx: CommandExecutionContext,
): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const workItemId = asWorkItemId(
    String(payload.workItemId ?? payload.issueNumber ?? "item-0"),
  );
  const files = readStageInvestigationFiles(payload.stageDir, payload.files);
  const events = Array.isArray(payload.events)
    ? payload.events.map((e) => String(e ?? ""))
    : typeof payload.events === "string"
      ? payload.events.split(",").filter(Boolean)
      : [];
  const rawOutcome = String(
    payload.outcome ?? (payload.pivot ? "prototype-ready" : "ready"),
  );
  const outcome: "ready" | "prototype-ready" | "needs-human" | "failed" =
    rawOutcome === "prototype-ready" ||
    rawOutcome === "needs-human" ||
    rawOutcome === "failed"
      ? rawOutcome
      : "ready";
  const body = renderInvestigationComment({
    workItemId,
    outcome,
    branchName: String(payload.branchName ?? payload.branch ?? ""),
    summary:
      typeof payload.summary === "string" && payload.summary
        ? payload.summary
        : `Investigation updated (${files.length} file(s), events: ${events.join(", ") || "none"})`,
    recommendations: [
      ...toStringArray(payload.recommendations),
      ...files.flatMap((f) => describeInvestigationFile(f, payload.summaries)),
    ],
  });
  if (
    typeof payload.outputFile === "string" &&
    payload.outputFile.trim() !== ""
  ) {
    mkdirSync(path.dirname(payload.outputFile), { recursive: true });
    writeFileSync(payload.outputFile, body, "utf8");
  }
  return {
    outputs: {
      "result-json": JSON.stringify({
        length: body.length,
        publishedCount: files.length,
        events,
      }),
      "comment-body": body,
    },
    summaryMarkdown: "",
  };
}

function toInvestigationPhases(raw: unknown): readonly InvestigationPhaseId[] {
  const valid = new Set<InvestigationPhaseId>([
    "problem-framing",
    "architecture-options",
    "prototype-spike",
    "verification-plan",
  ]);
  return toStringArray(raw).filter((p): p is InvestigationPhaseId =>
    valid.has(p as InvestigationPhaseId),
  );
}

function handlePlanInvestigationCompensation(
  ctx: CommandExecutionContext,
): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const workItemId = asWorkItemId(
    String(payload.workItemId ?? payload.issueNumber ?? "item-0"),
  );
  const branchName = String(
    payload.branchName ?? payload.investigationBranch ?? "",
  );
  const failureReason = String(
    payload.failureReason ??
      payload.trackerWriteError ??
      "investigation compensation triggered",
  );
  const plan = planInvestigationCompensation({
    workItemId,
    branchName,
    completedPhases: toInvestigationPhases(payload.completedPhases),
    failureReason,
    branchCreated: Boolean(payload.branchCreated ?? payload.branchPushed),
    humanEscalationNeeded: Boolean(payload.humanEscalationNeeded),
  });
  const actions = plan.steps.map((s) => `${s.action}:${s.target}`);
  const summary = plan.steps.map((s) => s.reason).join("; ") || "No actions";
  const compensationRequired = plan.steps.length > 0;
  const summaryMarkdown = compensationRequired
    ? renderStageStepSummary({
        stageId: `investigation compensation (#${String(payload.issueNumber ?? workItemId)})`,
        status: "fail",
        summary,
        detailsBody: `branch=${branchName || "none"}, actions=${actions.join("; ")}`,
      })
    : "";
  return {
    outputs: {
      "result-json": JSON.stringify(plan),
      "compensation-required": String(compensationRequired),
      "compensation-actions": JSON.stringify(actions),
      "compensation-summary": summary,
    },
    summaryMarkdown,
  };
}

export const INVESTIGATION_COMMANDS: readonly [
  string,
  (ctx: CommandExecutionContext) => CommandResult,
][] = [
  ["evaluate-existing-fix-precheck", handleEvaluateExistingFixPrecheck],
  ["render-investigation-comment", handleRenderInvestigationComment],
  ["plan-investigation-compensation", handlePlanInvestigationCompensation],
];
