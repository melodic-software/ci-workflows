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

export interface DeterministicExistingFixPrecheckInput {
  readonly issueNumber: number | string;
  readonly openPullRequests?: readonly {
    readonly number: number;
    readonly authorLogin?: string;
    readonly title?: string;
    readonly body?: string;
    readonly headRef?: string;
    readonly isDraft?: boolean;
  }[];
  readonly recentCommits?: readonly {
    readonly sha: string;
    readonly subject?: string;
    readonly message?: string;
  }[];
}

export interface DeterministicExistingFixPrecheckResult
  extends ExistingFixPivotResult {
  readonly skipLlm: boolean;
  readonly reason: string;
}

/**
 * Deterministic pre-check before launching dossier exploration/research LLM legs.
 * Scans open PRs and recent default-branch commits for explicit closing references
 * (`closes|fixes|resolves #<issueNumber>`) or issue-scoped branch names (`issue-<N>`).
 */
export function evaluateDeterministicExistingFixPrecheck(
  input: DeterministicExistingFixPrecheckInput,
): DeterministicExistingFixPrecheckResult {
  const issueNum = Number.parseInt(String(input.issueNumber ?? "").trim(), 10);
  if (!Number.isInteger(issueNum) || issueNum <= 0) {
    return Object.freeze({
      shouldPivot: false,
      mode: "author-fix",
      candidatePrNumber: null,
      candidateCommitSha: null,
      evidenceSources: Object.freeze([]),
      skipLlm: false,
      reason: "invalid-issue-number",
    });
  }

  const closingRe = new RegExp(
    `(?:^|[^a-z0-9_])(?:close|closes|closed|fix|fixes|fixed|resolve|resolves|resolved)[ \\t]*:?[ \\t]*#${issueNum}(?:$|[^0-9])`,
    "iu",
  );
  const branchRe = new RegExp(`(?:^|[-/])issue[-/]${issueNum}(?:$|[-/])`, "iu");

  const openPullRequests = (input.openPullRequests ?? []).map((pr) => {
    const title = String(pr.title ?? "");
    const body = String(pr.body ?? "");
    const headRef = String(pr.headRef ?? "");
    const matchesIssue =
      closingRe.test(title) || closingRe.test(body) || branchRe.test(headRef);
    return {
      number: pr.number,
      authorLogin: String(pr.authorLogin ?? ""),
      ...(pr.isDraft !== undefined ? { isDraft: pr.isDraft } : {}),
      matchesIssue,
    };
  });

  const mergedCommits = (input.recentCommits ?? []).map((commit) => {
    const message = String(commit.message ?? commit.subject ?? "");
    const subject = String(commit.subject ?? message.split("\n")[0] ?? "");
    return {
      sha: String(commit.sha ?? ""),
      subject,
      matchesIssue: closingRe.test(message),
    };
  });

  const pivot = evaluateExistingFixPivot({ openPullRequests, mergedCommits });
  return Object.freeze({
    ...pivot,
    skipLlm: pivot.shouldPivot,
    reason: pivot.shouldPivot
      ? "deterministic-existing-fix-detected"
      : "no-deterministic-existing-fix",
  });
}
