/**
 * Pure D6 open-PR file-overlap detector.
 * Computes deterministic file intersections against peer open PRs, emitting
 * advisory warnings on ordinary file overlap and escalating only when overlapping
 * files cross restricted or contract paths. Zero I/O.
 */

import { CHECK_SEVERITIES, type StageReport } from "#shared/kernel/index.ts";
import { renderStageStepSummary } from "#shared/presentation/index.ts";

export const DEFAULT_RESTRICTED_OVERLAP_PATTERNS: readonly RegExp[] =
  Object.freeze([
    /^\.github\/workflows\//u,
    /^\.github\/actions\//u,
    /^schemas\//u,
    /^packages\/automation-core\/src\/shared\/kernel\//u,
    /^packages\/automation-core\/src\/shared\/configuration\//u,
    /(?:^|\/)runner-policy(?:\/|$)/u,
    /(?:^|\/)(?:package\.json|tsconfig\.json|automation\.json|CODEOWNERS)$/u,
  ]);

export interface OpenPrChangedFiles {
  readonly prNumber: number;
  readonly headBranch?: string | undefined;
  readonly title?: string | undefined;
  readonly changedFiles: readonly string[];
}

export interface DetectOpenPrOverlapInput {
  readonly currentPrNumber?: number | undefined;
  readonly changedFiles: readonly string[];
  readonly openPrs: readonly OpenPrChangedFiles[];
  readonly restrictedPatterns?: readonly RegExp[] | undefined;
}

export interface PrOverlapMatch {
  readonly prNumber: number;
  readonly headBranch?: string | undefined;
  readonly title?: string | undefined;
  readonly overlappingFiles: readonly string[];
  readonly restrictedFiles: readonly string[];
  readonly severity: "advisory" | "escalate";
}

export interface OpenPrOverlapResult {
  readonly hasOverlap: boolean;
  readonly shouldEscalate: boolean;
  readonly severity: "none" | "advisory" | "escalate";
  readonly overlappingPrCount: number;
  readonly matches: readonly PrOverlapMatch[];
  readonly overlappingFiles: readonly string[];
  readonly restrictedOverlappingFiles: readonly string[];
  readonly summary: string;
  readonly report: StageReport;
  readonly summaryMarkdown: string;
}

function normalizeOverlapPath(rawPath: string): string {
  return String(rawPath || "")
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\.\//u, "");
}

function isRestrictedContractPath(
  filePath: string,
  patterns: readonly RegExp[],
): boolean {
  return patterns.some((pattern) => pattern.test(filePath));
}

function evaluatePeerPrMatch(params: {
  readonly peer: OpenPrChangedFiles;
  readonly currentSet: ReadonlySet<string>;
  readonly restrictedPatterns: readonly RegExp[];
}): PrOverlapMatch | null {
  const overlap = new Set<string>();
  for (const candidate of params.peer.changedFiles) {
    const norm = normalizeOverlapPath(candidate);
    if (norm && params.currentSet.has(norm)) overlap.add(norm);
  }
  if (overlap.size === 0) return null;

  const overlappingFiles = [...overlap].sort((a, b) => a.localeCompare(b));
  const restrictedFiles = overlappingFiles.filter((filePath) =>
    isRestrictedContractPath(filePath, params.restrictedPatterns),
  );
  return Object.freeze({
    prNumber: params.peer.prNumber,
    ...(params.peer.headBranch ? { headBranch: params.peer.headBranch } : {}),
    ...(params.peer.title ? { title: params.peer.title } : {}),
    overlappingFiles: Object.freeze(overlappingFiles),
    restrictedFiles: Object.freeze(restrictedFiles),
    severity:
      restrictedFiles.length > 0
        ? ("escalate" as const)
        : ("advisory" as const),
  });
}

function buildOverlapSummaryText(
  hasOverlap: boolean,
  shouldEscalate: boolean,
  matchCount: number,
  restrictedCount: number,
  overlappingCount: number,
): string {
  if (!hasOverlap) return "0 overlapping open PRs";
  if (shouldEscalate) {
    return `overlap with ${String(matchCount)} open PR(s) across ${String(restrictedCount)} restricted path(s)`;
  }
  return `advisory overlap with ${String(matchCount)} open PR(s) across ${String(overlappingCount)} file(s)`;
}

function collectMatchedPeers(input: DetectOpenPrOverlapInput): {
  readonly matches: readonly PrOverlapMatch[];
  readonly overlappingFiles: readonly string[];
  readonly restrictedOverlappingFiles: readonly string[];
} {
  const restrictedPatterns =
    input.restrictedPatterns ?? DEFAULT_RESTRICTED_OVERLAP_PATTERNS;
  const currentSet = new Set(
    input.changedFiles.map(normalizeOverlapPath).filter(Boolean),
  );
  const matches: PrOverlapMatch[] = [];
  const allOverlapping = new Set<string>();
  const allRestricted = new Set<string>();
  if (currentSet.size === 0) {
    return {
      matches: Object.freeze([]),
      overlappingFiles: Object.freeze([]),
      restrictedOverlappingFiles: Object.freeze([]),
    };
  }
  const sortedPrs = [...input.openPrs].sort((a, b) => a.prNumber - b.prNumber);
  for (const peer of sortedPrs) {
    if (peer.prNumber === input.currentPrNumber) continue;
    const match = evaluatePeerPrMatch({ peer, currentSet, restrictedPatterns });
    if (!match) continue;
    matches.push(match);
    for (const f of match.overlappingFiles) allOverlapping.add(f);
    for (const f of match.restrictedFiles) allRestricted.add(f);
  }
  return {
    matches: Object.freeze(matches),
    overlappingFiles: Object.freeze(
      [...allOverlapping].sort((a, b) => a.localeCompare(b)),
    ),
    restrictedOverlappingFiles: Object.freeze(
      [...allRestricted].sort((a, b) => a.localeCompare(b)),
    ),
  };
}

/**
 * Detect overlapping changed paths between this PR and peer open PRs.
 * Emits advisory warnings for standard overlaps and sets `shouldEscalate: true`
 * strictly when overlaps intersect restricted/contract paths.
 */
export function detectOpenPrOverlap(
  input: DetectOpenPrOverlapInput,
): OpenPrOverlapResult {
  const { matches, overlappingFiles, restrictedOverlappingFiles } =
    collectMatchedPeers(input);
  const hasOverlap = matches.length > 0;
  const shouldEscalate = restrictedOverlappingFiles.length > 0;
  const severity: "none" | "advisory" | "escalate" = shouldEscalate
    ? "escalate"
    : hasOverlap
      ? "advisory"
      : "none";
  const summary = buildOverlapSummaryText(
    hasOverlap,
    shouldEscalate,
    matches.length,
    restrictedOverlappingFiles.length,
    overlappingFiles.length,
  );
  const findings = matches.map((match) =>
    Object.freeze({
      severity: CHECK_SEVERITIES.WARNING,
      message: `PR #${String(match.prNumber)} (${match.severity}): ${match.overlappingFiles.slice(0, 5).join(", ")}`,
    }),
  );
  const report: StageReport = Object.freeze({
    stageId: "open-pr-overlap",
    status: hasOverlap ? ("pass" as const) : ("skip" as const),
    summary,
    metrics: Object.freeze({
      overlappingPrCount: matches.length,
      overlappingFileCount: overlappingFiles.length,
      restrictedOverlapCount: restrictedOverlappingFiles.length,
      shouldEscalate: shouldEscalate ? 1 : 0,
    }),
    ...(findings.length > 0 ? { findings: Object.freeze(findings) } : {}),
  });

  return Object.freeze({
    hasOverlap,
    shouldEscalate,
    severity,
    overlappingPrCount: matches.length,
    matches,
    overlappingFiles,
    restrictedOverlappingFiles,
    summary,
    report,
    summaryMarkdown: renderStageStepSummary(report),
  });
}
