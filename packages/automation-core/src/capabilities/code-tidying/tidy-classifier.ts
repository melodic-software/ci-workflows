export type TidyFindingKind =
  | "unused-export"
  | "unused-file"
  | "dead-branch"
  | "generated-residue";

export interface TidyCandidateFinding {
  readonly kind: TidyFindingKind;
  readonly path: string;
  readonly symbolName?: string;
  readonly confidence: "high" | "uncertain";
  readonly protectedExport?: boolean;
}

export interface TidyClassificationPlan {
  readonly safeToDelete: readonly TidyCandidateFinding[];
  readonly manualReviewRequired: readonly TidyCandidateFinding[];
  readonly protectedSkipped: readonly TidyCandidateFinding[];
}

/**
 * Purely partition dead-code and residue findings into safe automatic removals,
 * protected public entrypoint exclusions, and uncertain manual-review candidates.
 */
export function classifyTidyCandidates(
  candidates: readonly TidyCandidateFinding[],
): TidyClassificationPlan {
  const safeToDelete: TidyCandidateFinding[] = [];
  const manualReviewRequired: TidyCandidateFinding[] = [];
  const protectedSkipped: TidyCandidateFinding[] = [];

  for (const item of candidates) {
    if (item.protectedExport) {
      protectedSkipped.push(item);
      continue;
    }
    if (item.confidence === "high") {
      safeToDelete.push(item);
      continue;
    }
    manualReviewRequired.push(item);
  }

  return {
    safeToDelete,
    manualReviewRequired,
    protectedSkipped,
  };
}
