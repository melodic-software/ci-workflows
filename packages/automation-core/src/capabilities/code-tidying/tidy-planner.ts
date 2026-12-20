/**
 * Pure zero-I/O target planning and result evaluation for Loop 3 `code-tidying`.
 * Generalizes periodic codebase tidying cleanly across arbitrary repo layouts
 * without hardcoding repository-specific directories.
 */

import type { StageReport } from "#shared/kernel/index.ts";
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
  readonly harness_problems?: readonly string[] | undefined;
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

function normalizePathList(
  raw: readonly string[] | undefined,
): readonly string[] {
  if (raw === undefined) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const cleaned = trimTrailingChar(item.trim().replace(/^\.\//u, ""), "/");
    if (cleaned === "" || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

function matchesScope(target: string, scope: string): boolean {
  if (scope === "") return true;
  const needle = scope.trim().toLowerCase();
  const hay = target.toLowerCase();
  return hay === needle || hay.includes(needle);
}

function selectPeriodicAreas(input: PlanTidyTargetsInput): TidyTargetPlan {
  const maxStreak = Math.max(1, Math.trunc(input.maxFailureStreak ?? 3));
  const maxAreas = Math.max(1, Math.trunc(input.maxAreasPerRun ?? 2));
  const watermarkByArea = new Map(
    (input.watermarks ?? []).map((w) => [w.area, w]),
  );
  const skippedCooldownAreas: string[] = [];
  const eligible: { readonly area: string; readonly lastTs: number }[] = [];
  for (const area of normalizePathList(input.candidateAreas)) {
    if (!matchesScope(area, input.scope ?? "")) continue;
    const wm = watermarkByArea.get(area);
    if ((wm?.failedStreak ?? 0) >= maxStreak) {
      skippedCooldownAreas.push(area);
      continue;
    }
    const parsedTs = wm?.lastTidyTimestampIso
      ? Date.parse(wm.lastTidyTimestampIso)
      : 0;
    eligible.push({ area, lastTs: Number.isFinite(parsedTs) ? parsedTs : 0 });
  }
  eligible.sort(
    (left, right) =>
      left.lastTs - right.lastTs || left.area.localeCompare(right.area),
  );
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

/** Deterministically select repository-agnostic Loop 3 tidy targets and circuit-break failed areas. */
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
  if (
    status !== "changes-proposed" &&
    status !== "clean" &&
    status !== "skipped"
  ) {
    return null;
  }
  const targetsReviewed =
    typeof rec.targets_reviewed === "number" &&
    Number.isInteger(rec.targets_reviewed) &&
    rec.targets_reviewed >= 0
      ? rec.targets_reviewed
      : -1;
  if (targetsReviewed < 0) return null;
  const filesTidied = Array.isArray(rec.files_tidied)
    ? rec.files_tidied.filter(
        (v): v is string => typeof v === "string" && v.trim() !== "",
      )
    : null;
  if (filesTidied === null) return null;
  if (typeof rec.verification_command !== "string") return null;
  if (typeof rec.verification_passed !== "boolean") return null;
  if (typeof rec.summary !== "string" || rec.summary.trim() === "") return null;
  return {
    status,
    targets_reviewed: targetsReviewed,
    files_tidied: filesTidied,
    verification_command: rec.verification_command.trim(),
    verification_passed: rec.verification_passed,
    summary: rec.summary.trim(),
    ...(typeof rec.advisory_clones_addressed === "number"
      ? { advisory_clones_addressed: rec.advisory_clones_addressed }
      : {}),
  };
}

function buildInvalidTidyOutput(
  headSha: string | undefined,
): EvaluateTidyResultOutput {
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

/** Validate `tidy-code` output, enforce verification gate, and render <=40-line PR briefings. */
export function evaluateTidyResult(
  input: EvaluateTidyResultInput,
): EvaluateTidyResultOutput {
  const parsed = parseRawTidyOutput(input.rawOutput);
  if (parsed === null) return buildInvalidTidyOutput(input.headSha);
  const missingPatch =
    parsed.status === "changes-proposed" && !input.hasPatchArtifact;
  const failedVerify =
    parsed.status === "changes-proposed" && !parsed.verification_passed;
  const rejectionReason = missingPatch
    ? "Agent proposed changes but no patch artifact was exported"
    : failedVerify
      ? "Verification did not pass for proposed code tidying changes"
      : "";
  const shouldPublishPatch =
    parsed.status === "changes-proposed" && rejectionReason === "";
  const effectiveStatus: EvaluateTidyResultOutput["status"] =
    rejectionReason !== "" ? "failed" : parsed.status;
  const prBody = renderPrBriefing({
    summaryLines: [parsed.summary],
    fixLines:
      parsed.files_tidied.length > 0
        ? parsed.files_tidied.slice(0, 8).map((f) => `Tidied \`${f}\``)
        : ["Removed dead code and normalized duplicate helpers."],
    verificationLines: [
      parsed.verification_command
        ? `Ran \`${parsed.verification_command}\` inside isolated execution (passed=${String(parsed.verification_passed)}).`
        : "Verified inside isolated execution prior to patch export.",
    ],
    relatedNotes: [
      `Periodic Loop 3 tidying targeting \`${input.baseBranch || "main"}\` (${formatShortSha(input.headSha ?? "") || "HEAD"}, ${input.advisoryCloneCount ?? 0} advisory clone hint(s))`,
    ],
  });
  const stickyComment = renderStickyCard({
    capability: "tidy-code",
    heading: "Tidy Code",
    outcome:
      effectiveStatus === "failed"
        ? "fail"
        : parsed.status === "changes-proposed"
          ? "pass"
          : parsed.status === "clean"
            ? "clean"
            : "skipped",
    ...(input.headSha ? { sha: input.headSha } : {}),
    summary: rejectionReason || parsed.summary,
    meta: {
      status: effectiveStatus,
      files: parsed.files_tidied.length,
      clonesHinted: input.advisoryCloneCount ?? 0,
    },
    ...(parsed.files_tidied.length > 0
      ? { bulletItems: parsed.files_tidied.slice(0, 12).map((f) => `\`${f}\``) }
      : {}),
    detailsSummary: "Code Tidying Verification & Details",
    detailsBody: prBody,
  });
  const report: StageReport = Object.freeze({
    stageId: "tidy-code",
    status:
      effectiveStatus === "failed"
        ? "fail"
        : parsed.status === "skipped"
          ? "skip"
          : "pass",
    summary: rejectionReason || parsed.summary,
    metrics: Object.freeze({
      targetsReviewed: parsed.targets_reviewed,
      filesTidied: parsed.files_tidied.length,
      advisoryClonesHinted: input.advisoryCloneCount ?? 0,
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
