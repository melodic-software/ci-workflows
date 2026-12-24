import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  evaluateDeterministicExistingFixPrecheck,
  type InvestigationPhaseId,
  type MergedCommitRef,
  planInvestigationCompensation,
  renderInvestigationComment,
  renderStageStepSummary,
} from "#automation-core";

import { asRecord } from "./auto-merge-snapshot.ts";
import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { readPayload, toNonEmptyStrings, writeRequestedOutputFile } from "./payload.ts";
import { readWorkItemId } from "./triage-helpers.ts";

function normalizeCommits(raw: unknown): readonly MergedCommitRef[] {
  if (!Array.isArray(raw)) return [];
  const commits: MergedCommitRef[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (rec === null) continue;
    commits.push({
      sha: String(rec.sha ?? ""),
      message: String(rec.message ?? ""),
      changedPaths: toNonEmptyStrings(rec.changedPaths),
    });
  }
  return commits;
}

function handleEvaluateExistingFixPrecheck(ctx: CommandExecutionContext): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const workItemId = readWorkItemId(payload);
  const result = evaluateDeterministicExistingFixPrecheck({
    workItemId,
    candidatePaths: toNonEmptyStrings(payload.candidatePaths ?? payload.targets),
    recentDefaultBranchCommits: normalizeCommits(
      payload.recentDefaultBranchCommits ?? payload.recentCommits,
    ),
  });
  return {
    outputs: {
      "result-json": JSON.stringify(result),
      "existing-fix-pivot": String(
        result.status === "candidate-existing-fix" && !result.requiresVerificationRun,
      ),
      "existing-fix-mode": result.status,
      "existing-fix-evidence": result.matchingCommits.map((c) => c.sha).join(","),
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

function describeInvestigationFile(
  file: { readonly fileName: string; readonly content: string },
  summaries: unknown,
): readonly string[] {
  const entry = asRecord(asRecord(summaries)?.[file.fileName]);
  const summary = typeof entry?.summary === "string" ? entry.summary.trim() : "";
  const affected = toNonEmptyStrings(entry?.affectedFiles);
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

function parseInvestigationEvents(raw: unknown): readonly string[] {
  if (Array.isArray(raw)) return raw.map((e) => String(e ?? ""));
  if (typeof raw === "string") return raw.split(",").filter(Boolean);
  return [];
}

function normalizeInvestigationOutcome(
  raw: unknown,
  pivot: unknown,
): "ready" | "prototype-ready" | "needs-human" | "failed" {
  const value = String(raw ?? (pivot ? "prototype-ready" : "ready"));
  if (value === "prototype-ready" || value === "needs-human" || value === "failed") return value;
  return "ready";
}

function buildInvestigationSummary(
  explicitSummary: unknown,
  artifacts: readonly string[],
  filesCount: number,
  events: readonly string[],
): string {
  if (typeof explicitSummary === "string" && explicitSummary) return explicitSummary;
  const eventText = events.join(", ") || "none";
  if (artifacts.length > 0) {
    return `Published issue artifact(s): ${artifacts.join(", ")} (events: ${eventText})`;
  }
  return `Investigation updated (${filesCount} file(s), events: ${eventText})`;
}

function handleRenderInvestigationComment(ctx: CommandExecutionContext): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const workItemId = readWorkItemId(payload);
  const files = readStageInvestigationFiles(payload.stageDir, payload.files);
  const events = parseInvestigationEvents(payload.events);
  const outcome = normalizeInvestigationOutcome(payload.outcome, payload.pivot);
  const branchName = String(payload.branchName ?? payload.branch ?? "").trim();
  const artifacts = toNonEmptyStrings(payload.artifacts);
  const effectiveArtifacts = artifacts.length > 0 ? artifacts : files.map((f) => f.fileName);
  const capability =
    events.includes("explored") && !events.includes("researched") ? "exploration" : "research";
  const body = renderInvestigationComment({
    workItemId,
    outcome,
    capability,
    ...(branchName ? { branchName } : {}),
    ...(effectiveArtifacts.length > 0 ? { artifacts: effectiveArtifacts } : {}),
    summary: buildInvestigationSummary(payload.summary, effectiveArtifacts, files.length, events),
    recommendations: [
      ...toNonEmptyStrings(payload.recommendations),
      ...files.flatMap((f) => describeInvestigationFile(f, payload.summaries)),
    ],
  });
  writeRequestedOutputFile(payload, body);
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
  return toNonEmptyStrings(raw).filter((p): p is InvestigationPhaseId =>
    valid.has(p as InvestigationPhaseId),
  );
}

function handlePlanInvestigationCompensation(ctx: CommandExecutionContext): CommandResult {
  const payload = readPayload(ctx.payloadFile, ctx.payload);
  const workItemId = readWorkItemId(payload);
  const branchName = String(payload.branchName ?? payload.investigationBranch ?? "");
  const failureReason = String(
    payload.failureReason ?? payload.trackerWriteError ?? "investigation compensation triggered",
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
