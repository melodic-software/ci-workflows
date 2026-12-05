/**
 * Wave 3.2 `verify-existing-fix` pivot helper:
 * Switches downstream work to verification mode instead of authoring a competing patch
 * whenever exploration, research, open PRs, or merged commits confirm an existing fix.
 * Utility/debug bots are treated as evidence-only, never fix-ownership claims.
 */

const UTILITY_BOT_SUFFIX = "[bot]";

export interface ExistingFixPivotParams {
  readonly exploreExistingFixDetected?: boolean;
  readonly researchExistingFixDetected?: boolean;
  readonly evidence?: readonly string[];
  readonly openPullRequests?: readonly {
    readonly number: number;
    readonly authorLogin: string;
    readonly isDraft?: boolean;
    readonly matchesIssue?: boolean;
  }[];
  readonly mergedCommits?: readonly {
    readonly sha: string;
    readonly subject: string;
    readonly matchesIssue?: boolean;
  }[];
}

export interface ExistingFixPivotResult {
  readonly shouldPivot: boolean;
  readonly mode: "verify-existing-fix" | "author-fix";
  readonly candidatePrNumber: number | null;
  readonly candidateCommitSha: string | null;
  readonly evidenceSources: readonly string[];
}

/**
 * Evaluate whether an issue should pivot from authoring a new patch to verifying an existing fix.
 */
export function evaluateExistingFixPivot({
  exploreExistingFixDetected = false,
  researchExistingFixDetected = false,
  evidence = [],
  openPullRequests = [],
  mergedCommits = [],
}: ExistingFixPivotParams): ExistingFixPivotResult {
  const matchingOpenPr = openPullRequests.find(
    (pr) =>
      pr.matchesIssue !== false &&
      !pr.authorLogin.toLowerCase().endsWith(UTILITY_BOT_SUFFIX),
  );
  const matchingCommit = mergedCommits.find((c) => c.matchesIssue !== false);

  const shouldPivot = Boolean(
    exploreExistingFixDetected ||
      researchExistingFixDetected ||
      matchingOpenPr ||
      matchingCommit,
  );

  const evidenceSources: string[] = [...evidence];
  if (exploreExistingFixDetected) evidenceSources.push("dossier:explore");
  if (researchExistingFixDetected) evidenceSources.push("dossier:research");
  if (matchingOpenPr) {
    evidenceSources.push(`open-pr:#${matchingOpenPr.number}`);
  }
  if (matchingCommit) {
    evidenceSources.push(`merged-commit:${matchingCommit.sha.slice(0, 12)}`);
  }

  return Object.freeze({
    shouldPivot,
    mode: shouldPivot ? "verify-existing-fix" : "author-fix",
    candidatePrNumber: matchingOpenPr?.number ?? null,
    candidateCommitSha: matchingCommit?.sha ?? null,
    evidenceSources: Object.freeze([...new Set(evidenceSources)]),
  });
}
