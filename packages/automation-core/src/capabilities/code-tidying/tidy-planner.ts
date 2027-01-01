import type { HarnessProblemEntry, StageReport } from "#shared/kernel/index.ts";
import {
  formatShortSha,
  renderPrBriefing,
  renderStageStepSummary,
  renderStickyCard,
} from "#shared/presentation/index.ts";
import { trimTrailingChar } from "#shared/runtime/index.ts";

export interface TidyAreaWatermark {
  readonly area: string;
  readonly failedStreak: number;
  readonly lastTidyTimestampIso?: string | undefined;
}

export interface PlanTidyTargetsInput {
  readonly candidateAreas: readonly string[];
  readonly explicitTargets?: readonly string[] | undefined;
  readonly changedFiles?: readonly string[] | undefined;
  readonly scope?: string | undefined;
  readonly watermarks?: readonly TidyAreaWatermark[] | undefined;
  readonly hasOpenTidyPr?: boolean | undefined;
  readonly maxFailureStreak?: number | undefined;
  readonly maxAreasPerRun?: number | undefined;
}

export interface TidyTargetPlan {
  readonly shouldRun: boolean;
  readonly selectedTargets: readonly string[];
  readonly skippedCooldownAreas: readonly string[];
  readonly mode: "explicit-targets" | "diff-range" | "periodic-area";
  readonly reason: string;
}

export type TidyOutcomeStatus = "changes-proposed" | "clean" | "skipped";

export interface TidyAgentOutput {
  readonly status: TidyOutcomeStatus;
  readonly targets_reviewed: number;
  readonly files_tidied: readonly string[];
  readonly verification_command: string;
  readonly verification_passed: boolean;
  readonly summary: string;
  readonly advisory_clones_addressed?: number | undefined;
  readonly harness_problems?: readonly HarnessProblemEntry[] | undefined;
}

export interface EvaluateTidyResultInput {
  readonly rawOutput: unknown;
  readonly hasPatchArtifact: boolean;
  readonly headSha?: string | undefined;
  readonly baseBranch?: string | undefined;
  readonly advisoryCloneCount?: number | undefined;
}

export interface EvaluateTidyResultOutput {
  readonly valid: boolean;
  readonly status: TidyOutcomeStatus | "failed";
  readonly shouldPublishPatch: boolean;
  readonly rejectionReason: string;
  readonly filesTidiedCount: number;
  readonly summary: string;
  readonly prBody: string;
  readonly stickyComment: string;
  readonly report: StageReport;
  readonly summaryMarkdown: string;
}

function normalizePathList(raw: readonly string[] | undefined): readonly string[] {
  const cleaned = (raw ?? []).map((item) =>
    trimTrailingChar(item.trim().replace(/^\.\//u, ""), "/"),
  );
  return [...new Set(cleaned)].filter((path) => path !== "");
}

function matchesScope(target: string, scope: string): boolean {
  return target.toLowerCase().includes(scope.trim().toLowerCase());
}

function lastTidyTime(watermark: TidyAreaWatermark | undefined): number {
  const timestamp = Date.parse(watermark?.lastTidyTimestampIso ?? "");
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function selectPeriodicAreas(input: PlanTidyTargetsInput): TidyTargetPlan {
  const maxStreak = Math.max(1, Math.trunc(input.maxFailureStreak ?? 3));
  const maxAreas = Math.max(1, Math.trunc(input.maxAreasPerRun ?? 2));
  const watermarkByArea = new Map((input.watermarks ?? []).map((w) => [w.area, w]));
  const skippedCooldownAreas: string[] = [];
  const eligible: { readonly area: string; readonly lastTs: number }[] = [];
  for (const area of normalizePathList(input.candidateAreas)) {
    if (!matchesScope(area, input.scope ?? "")) continue;
    const wm = watermarkByArea.get(area);
    if ((wm?.failedStreak ?? 0) >= maxStreak) {
      skippedCooldownAreas.push(area);
      continue;
    }
    eligible.push({ area, lastTs: lastTidyTime(wm) });
  }
  eligible.sort((left, right) => left.lastTs - right.lastTs || left.area.localeCompare(right.area));
  const selectedTargets = eligible.slice(0, maxAreas).map((e) => e.area);
  return {
    shouldRun: selectedTargets.length > 0,
    selectedTargets,
    skippedCooldownAreas,
    mode: "periodic-area",
    reason:
      selectedTargets.length > 0
        ? `Selected ${selectedTargets.length} periodic tidying area(s)`
        : skippedCooldownAreas.length > 0
          ? "All candidate areas are paused by failure circuit breaker"
          : "No eligible areas available for code tidying",
  };
}

export function planTidyTargets(input: PlanTidyTargetsInput): TidyTargetPlan {
  if (input.hasOpenTidyPr) {
    return {
      shouldRun: false,
      selectedTargets: [],
      skippedCooldownAreas: [],
      mode: "periodic-area",
      reason: "An open chore/tidy-code pull request already exists",
    };
  }
  const explicit = normalizePathList(input.explicitTargets).filter((p) =>
    matchesScope(p, input.scope ?? ""),
  );
  if (explicit.length > 0) {
    return {
      shouldRun: true,
      selectedTargets: explicit,
      skippedCooldownAreas: [],
      mode: "explicit-targets",
      reason: `Selected ${explicit.length} explicit target(s)`,
    };
  }
  const changed = normalizePathList(input.changedFiles).filter((p) =>
    matchesScope(p, input.scope ?? ""),
  );
  if (changed.length > 0) {
    return {
      shouldRun: true,
      selectedTargets: changed.slice(0, 40),
      skippedCooldownAreas: [],
      mode: "diff-range",
      reason: `Selected ${Math.min(40, changed.length)} file(s) from commit range`,
    };
  }
  return selectPeriodicAreas(input);
}

function parseRawTidyOutput(raw: unknown): TidyAgentOutput | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const status = rec.status;
  if (status !== "changes-proposed" && status !== "clean" && status !== "skipped") {
    return null;
  }
  const targetsReviewed = rec.targets_reviewed;
  if (
    typeof targetsReviewed !== "number" ||
    !Number.isInteger(targetsReviewed) ||
    targetsReviewed < 0
  ) {
    return null;
  }
  if (!Array.isArray(rec.files_tidied)) return null;
  if (typeof rec.verification_command !== "string") return null;
  if (typeof rec.verification_passed !== "boolean") return null;
  if (typeof rec.summary !== "string" || rec.summary.trim() === "") return null;
  return {
    status,
    targets_reviewed: targetsReviewed,
    files_tidied: rec.files_tidied.filter(
      (v): v is string => typeof v === "string" && v.trim() !== "",
    ),
    verification_command: rec.verification_command.trim(),
    verification_passed: rec.verification_passed,
    summary: rec.summary.trim(),
  };
}

function buildInvalidTidyOutput(headSha: string | undefined): EvaluateTidyResultOutput {
  const report: StageReport = Object.freeze({
    stageId: "tidy-code",
    status: "fail",
    summary: "Invalid or missing tidy-code structured output",
  });
  return {
    valid: false,
    status: "failed",
    shouldPublishPatch: false,
    rejectionReason: "Structured output did not satisfy tidy.schema.json",
    filesTidiedCount: 0,
    summary: report.summary,
    prBody: "",
    stickyComment: renderStickyCard({
      capability: "tidy-code",
      heading: "Tidy Code",
      outcome: "fail",
      ...(headSha ? { sha: headSha } : {}),
      summary: report.summary,
      detailsSummary: "Tidy Output Validation",
      detailsBody: "Structured output did not satisfy tidy.schema.json.",
    }),
    report,
    summaryMarkdown: renderStageStepSummary(report),
  };
}

function tidyBriefing(input: EvaluateTidyResultInput, parsed: TidyAgentOutput): string {
  const hints =
    input.advisoryCloneCount === undefined
      ? ""
      : `, ${input.advisoryCloneCount} advisory clone hint(s)`;
  return renderPrBriefing({
    noIssueReason: "periodic code tidying.",
    summaryLines: [parsed.summary],
    fixLines:
      parsed.files_tidied.length > 0
        ? parsed.files_tidied.slice(0, 8).map((f) => `Tidied \`${f}\``)
        : ["Removed dead code and normalized duplicate helpers."],
    verificationLines: [
      parsed.verification_command
        ? `Ran \`${parsed.verification_command}\` inside isolated execution (passed=${String(parsed.verification_passed)}).`
        : "No verification command was reported, so nothing is recorded as checked.",
    ],
    relatedNotes: [
      `Periodic Loop 3 tidying targeting \`${input.baseBranch || "main"}\` (${formatShortSha(input.headSha ?? "") || "HEAD"}${hints})`,
    ],
  });
}

function tidyRejectionReason(parsed: TidyAgentOutput, hasPatchArtifact: boolean): string {
  if (parsed.status !== "changes-proposed") return "";
  if (!hasPatchArtifact)
    return "Agent proposed changes, but no patch was stored: the change was empty, or the scan refused it. The job of the agent says which";
  return parsed.verification_passed
    ? ""
    : "Verification did not pass for proposed code tidying changes";
}

export function evaluateTidyResult(input: EvaluateTidyResultInput): EvaluateTidyResultOutput {
  const parsed = parseRawTidyOutput(input.rawOutput);
  if (parsed === null) return buildInvalidTidyOutput(input.headSha);
  const rejectionReason = tidyRejectionReason(parsed, input.hasPatchArtifact);
  const shouldPublishPatch = parsed.status === "changes-proposed" && rejectionReason === "";
  const effectiveStatus = rejectionReason === "" ? parsed.status : "failed";
  const prBody = tidyBriefing(input, parsed);
  const stickyComment = renderStickyCard({
    capability: "tidy-code",
    heading: "Tidy Code",
    outcome:
      effectiveStatus === "failed"
        ? "fail"
        : parsed.status === "changes-proposed"
          ? "pass"
          : parsed.status,
    ...(input.headSha ? { sha: input.headSha } : {}),
    summary: rejectionReason || parsed.summary,
    meta: {
      status: effectiveStatus,
      files: parsed.files_tidied.length,
      clonesHinted: input.advisoryCloneCount ?? "",
    },
    ...(parsed.files_tidied.length > 0
      ? { bulletItems: parsed.files_tidied.slice(0, 12).map((f) => `\`${f}\``) }
      : {}),
    detailsSummary: "Code Tidying Verification & Details",
    detailsBody: prBody,
  });
  const report: StageReport = Object.freeze({
    stageId: "tidy-code",
    status: effectiveStatus === "failed" ? "fail" : parsed.status === "skipped" ? "skip" : "pass",
    summary: rejectionReason || parsed.summary,
    metrics: Object.freeze({
      targetsReviewed: parsed.targets_reviewed,
      filesTidied: parsed.files_tidied.length,
      ...(input.advisoryCloneCount === undefined
        ? {}
        : { advisoryClonesHinted: input.advisoryCloneCount }),
      shouldPublishPatch,
    }),
  });
  return {
    valid: true,
    status: effectiveStatus,
    shouldPublishPatch,
    rejectionReason,
    filesTidiedCount: parsed.files_tidied.length,
    summary: parsed.summary,
    prBody,
    stickyComment,
    report,
    summaryMarkdown: renderStageStepSummary(report),
  };
}
