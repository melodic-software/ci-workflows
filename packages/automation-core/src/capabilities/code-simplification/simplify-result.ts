/**
 * Pure zero-I/O evaluation and presentation helpers for `code-simplification`.
 * Validates agent output against `simplify.schema.json` constraints and renders
 * <=40-line PR briefings and sticky comments via `#shared/presentation/index.ts`.
 */

import type { StageReport } from "#shared/kernel/index.ts";
import {
  formatShortSha,
  renderPrBriefing,
  renderStageStepSummary,
  renderStickyCard,
} from "#shared/presentation/index.ts";

export type SimplifyOutcomeStatus = "changes-proposed" | "clean" | "skipped";

export interface SimplifyAgentOutput {
  readonly status: SimplifyOutcomeStatus;
  readonly commits_reviewed: number;
  readonly files_simplified: readonly string[];
  readonly verification_command: string;
  readonly verification_passed: boolean;
  readonly summary: string;
  readonly harness_problems?: readonly string[] | undefined;
}

export interface EvaluateSimplifyResultInput {
  readonly rawOutput: unknown;
  readonly hasPatchArtifact: boolean;
  readonly headSha?: string | undefined;
  readonly prNumber?: number | undefined;
  readonly baseBranch?: string | undefined;
  readonly targets?: readonly string[] | undefined;
}

export interface EvaluateSimplifyResultOutput {
  readonly valid: boolean;
  readonly status: SimplifyOutcomeStatus | "failed";
  readonly shouldPublishPatch: boolean;
  readonly rejectionReason: string;
  readonly filesSimplifiedCount: number;
  readonly commitsReviewed: number;
  readonly verificationCommand: string;
  readonly verificationPassed: boolean;
  readonly summary: string;
  readonly prBody: string;
  readonly stickyComment: string;
  readonly report: StageReport;
  readonly summaryMarkdown: string;
}

function parseRawAgentOutput(raw: unknown): SimplifyAgentOutput | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const status = rec.status;
  if (
    status !== "changes-proposed" &&
    status !== "clean" &&
    status !== "skipped"
  ) {
    return null;
  }
  const commitsReviewed =
    typeof rec.commits_reviewed === "number" &&
    Number.isInteger(rec.commits_reviewed) &&
    rec.commits_reviewed >= 0
      ? rec.commits_reviewed
      : -1;
  if (commitsReviewed < 0) return null;
  const filesSimplified = Array.isArray(rec.files_simplified)
    ? rec.files_simplified.filter(
        (v): v is string => typeof v === "string" && v.trim() !== "",
      )
    : null;
  if (filesSimplified === null) return null;
  if (typeof rec.verification_command !== "string") return null;
  if (typeof rec.verification_passed !== "boolean") return null;
  if (typeof rec.summary !== "string" || rec.summary.trim() === "") return null;
  const problems = Array.isArray(rec.harness_problems)
    ? rec.harness_problems.filter(
        (v): v is string => typeof v === "string" && v.trim() !== "",
      )
    : undefined;
  return {
    status,
    commits_reviewed: commitsReviewed,
    files_simplified: filesSimplified,
    verification_command: rec.verification_command.trim(),
    verification_passed: rec.verification_passed,
    summary: rec.summary.trim(),
    ...(problems !== undefined && problems.length > 0
      ? { harness_problems: problems }
      : {}),
  };
}

function buildSimplifyPrBody(params: {
  readonly parsed: SimplifyAgentOutput;
  readonly headSha?: string | undefined;
  readonly baseBranch?: string | undefined;
  readonly prNumber?: number | undefined;
}): string {
  const { parsed } = params;
  const verificationLine = parsed.verification_command
    ? `Ran \`${parsed.verification_command}\` inside isolated execution (passed=${String(parsed.verification_passed)}).`
    : "Verified inside isolated execution prior to patch export.";
  const fixLines =
    parsed.files_simplified.length > 0
      ? parsed.files_simplified
          .slice(0, 8)
          .map((file) => `Simplified \`${file}\``)
      : ["Behavior-preserving structural simplification."];
  return renderPrBriefing({
    summaryLines: [parsed.summary],
    fixLines,
    verificationLines: [verificationLine],
    relatedNotes: [
      params.prNumber !== undefined
        ? `Target PR #${params.prNumber} (${params.baseBranch || "main"})`
        : `Batch simplification targeting \`${params.baseBranch || "main"}\` (${formatShortSha(params.headSha ?? "") || "HEAD"})`,
    ],
  });
}

function resolvePublicationGate(
  parsed: SimplifyAgentOutput,
  hasPatchArtifact: boolean,
): { readonly shouldPublishPatch: boolean; readonly rejectionReason: string } {
  if (parsed.status !== "changes-proposed") {
    return { shouldPublishPatch: false, rejectionReason: "" };
  }
  if (!hasPatchArtifact) {
    return {
      shouldPublishPatch: false,
      rejectionReason:
        "Agent proposed changes but no patch artifact was exported",
    };
  }
  if (!parsed.verification_passed) {
    return {
      shouldPublishPatch: false,
      rejectionReason: "Verification did not pass for proposed simplifications",
    };
  }
  return { shouldPublishPatch: true, rejectionReason: "" };
}

function buildInvalidSimplifyResult(
  headSha: string | undefined,
): EvaluateSimplifyResultOutput {
  const report: StageReport = Object.freeze({
    stageId: "simplify-code",
    status: "fail",
    summary: "Invalid or missing simplify-code structured output",
  });
  const stickyComment = renderStickyCard({
    capability: "simplify-code",
    heading: "Simplify Code",
    outcome: "fail",
    ...(headSha ? { sha: headSha } : {}),
    summary: report.summary,
    detailsSummary: "Simplify Output Validation",
    detailsBody: "Structured output did not satisfy simplify.schema.json.",
  });
  return {
    valid: false,
    status: "failed",
    shouldPublishPatch: false,
    rejectionReason: "Structured output did not satisfy simplify.schema.json",
    filesSimplifiedCount: 0,
    commitsReviewed: 0,
    verificationCommand: "",
    verificationPassed: false,
    summary: report.summary,
    prBody: "",
    stickyComment,
    report,
    summaryMarkdown: renderStageStepSummary(report),
  };
}

/** Evaluate parsed `simplify-code` agent output and render briefings & sticky cards. */
export function evaluateSimplifyResult(
  input: EvaluateSimplifyResultInput,
): EvaluateSimplifyResultOutput {
  const parsed = parseRawAgentOutput(input.rawOutput);
  if (parsed === null) return buildInvalidSimplifyResult(input.headSha);

  const gate = resolvePublicationGate(parsed, input.hasPatchArtifact);
  const effectiveStatus: EvaluateSimplifyResultOutput["status"] =
    gate.rejectionReason !== "" ? "failed" : parsed.status;
  const stickyOutcome =
    effectiveStatus === "failed"
      ? "fail"
      : parsed.status === "changes-proposed"
        ? "pass"
        : parsed.status === "clean"
          ? "clean"
          : "skipped";
  const prBody = buildSimplifyPrBody({
    parsed,
    headSha: input.headSha,
    baseBranch: input.baseBranch,
    prNumber: input.prNumber,
  });
  const stickyComment = renderStickyCard({
    capability: "simplify-code",
    heading: "Simplify Code",
    outcome: stickyOutcome,
    ...(input.headSha ? { sha: input.headSha } : {}),
    summary: gate.rejectionReason || parsed.summary,
    meta: {
      status: effectiveStatus,
      files: parsed.files_simplified.length,
      commits: parsed.commits_reviewed,
    },
    ...(parsed.files_simplified.length > 0
      ? {
          bulletItems: parsed.files_simplified
            .slice(0, 12)
            .map((f) => `\`${f}\``),
        }
      : {}),
    detailsSummary: "Simplification Verification & Details",
    detailsBody: prBody,
  });
  const report: StageReport = Object.freeze({
    stageId: "simplify-code",
    status:
      effectiveStatus === "failed"
        ? "fail"
        : parsed.status === "skipped"
          ? "skip"
          : "pass",
    summary: gate.rejectionReason || parsed.summary,
    metrics: Object.freeze({
      commitsReviewed: parsed.commits_reviewed,
      filesSimplified: parsed.files_simplified.length,
      verificationPassed: parsed.verification_passed,
      shouldPublishPatch: gate.shouldPublishPatch,
    }),
  });
  return {
    valid: true,
    status: effectiveStatus,
    shouldPublishPatch: gate.shouldPublishPatch,
    rejectionReason: gate.rejectionReason,
    filesSimplifiedCount: parsed.files_simplified.length,
    commitsReviewed: parsed.commits_reviewed,
    verificationCommand: parsed.verification_command,
    verificationPassed: parsed.verification_passed,
    summary: parsed.summary,
    prBody,
    stickyComment,
    report,
    summaryMarkdown: renderStageStepSummary(report),
  };
}
