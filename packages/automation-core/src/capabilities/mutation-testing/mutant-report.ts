import {
  escapeMarkdownTableCell,
  normalizeEmDashes,
  sanitizeInlineText,
} from "#shared/presentation/index.ts";

export type MutantClassification = "actionable-gap" | "equivalent-or-benign";

export interface SurvivingMutantRecord {
  readonly id: string;
  readonly path: string;
  readonly line: number;
  readonly mutator: string;
  readonly replacementPreview: string;
  readonly inChangedDiff: boolean;
  readonly classification?: MutantClassification;
  readonly rationale?: string;
}

export interface DiffMutationSummaryReport {
  readonly totalMutantsEvaluated: number;
  readonly killedCount: number;
  readonly diffScopedSurvivors: readonly SurvivingMutantRecord[];
  readonly suppressedOutsideDiffCount: number;
  readonly hasGateThreshold: false;
  readonly summary: string;
}

/**
 * Classify surviving mutants scoped strictly to changed PR diff hunks, without
 * imposing any brittle numeric kill-rate `%` gate (retired in favor of diff-scoped survivor classification).
 */
export function buildDiffMutationSummaryReport(input: {
  readonly totalMutantsEvaluated: number;
  readonly killedCount: number;
  readonly survivors: readonly SurvivingMutantRecord[];
  readonly maxReportItems?: number;
}): DiffMutationSummaryReport {
  const limit = Math.max(1, Math.trunc(input.maxReportItems ?? 25));
  const diffScopedAll = input.survivors.filter((item) => item.inChangedDiff);
  const suppressedOutsideDiffCount =
    input.survivors.length - diffScopedAll.length;
  const diffScopedSurvivors = diffScopedAll.slice(0, limit);

  return {
    totalMutantsEvaluated: input.totalMutantsEvaluated,
    killedCount: input.killedCount,
    diffScopedSurvivors,
    suppressedOutsideDiffCount,
    hasGateThreshold: false,
    summary:
      diffScopedSurvivors.length === 0
        ? `No surviving mutants in changed PR hunks (${input.totalMutantsEvaluated} evaluated)`
        : `${diffScopedSurvivors.length} surviving mutant(s) flagged in changed diff lines for behavioral test review`,
  };
}

/** Render a concise Markdown surviving-mutant diagnostic table for PR review context. */
export function formatDiffMutationMarkdown(
  report: DiffMutationSummaryReport,
): string {
  if (report.diffScopedSurvivors.length === 0) {
    return `### Mutation Testing - ${sanitizeInlineText(report.summary)}`;
  }
  const lines: string[] = [
    `### Mutation Testing - ${report.diffScopedSurvivors.length} diff-scoped survivor(s)`,
    "",
    "| File | Line | Mutator | Preview |",
    "| --- | ---: | --- | --- |",
  ];
  for (const mutant of report.diffScopedSurvivors) {
    lines.push(
      `| ${escapeMarkdownTableCell(mutant.path)} | ${mutant.line} | ${escapeMarkdownTableCell(mutant.mutator)} | ${escapeMarkdownTableCell(mutant.replacementPreview)} |`,
    );
  }
  return normalizeEmDashes(lines.join("\n"));
}
