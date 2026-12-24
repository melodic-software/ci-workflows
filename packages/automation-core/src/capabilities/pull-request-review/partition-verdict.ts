/**
 * Pure per-partition structured review validator and lane reducer for `verdict-reducer.ts`.
 * Zero Node builtins, zero I/O.
 */

import { hasBlockingFinding } from "./semantic-classifier-routing.ts";
import type {
  CoverageMode,
  IndexedPartitionContract,
  PartitionValidationResult,
  PartitionVerdictEntry,
  ReviewFindingRecord,
  ValidatePartitionReviewParams,
} from "./verdict-types.ts";

const LANE_VERDICT_PRIORITY: Readonly<
  Record<ValidatePartitionReviewParams["lane"], Readonly<Record<string, number>>>
> = Object.freeze({
  "code-review": Object.freeze({
    fail: 4,
    "changes-requested": 3,
    escalate: 2,
    pass: 1,
  }),
  "security-review": Object.freeze({
    fail: 3,
    escalate: 2,
    pass: 1,
  }),
});

const BLOCKED_PASS_VERDICT = Object.freeze({
  "code-review": "changes-requested",
  "security-review": "fail",
});

/** Normalize a repository-relative path for set comparison. */
export function normalizeReviewedPath(p: unknown): string {
  return String(p ?? "")
    .trim()
    .replace(/^\.\//u, "")
    .replaceAll("\\", "/");
}

function failPartition(reason: string): PartitionValidationResult {
  return Object.freeze({
    ok: false,
    verdict: "fail",
    reason,
    findings: Object.freeze([]),
  });
}

function unreviewedRequiredFiles(
  required: readonly string[] | undefined,
  filesReviewed: unknown,
): readonly string[] {
  const reviewed = new Set(
    Array.isArray(filesReviewed) ? filesReviewed.map(normalizeReviewedPath) : [],
  );
  return (required ?? [])
    .map(normalizeReviewedPath)
    .filter((file) => Boolean(file) && !reviewed.has(file));
}

/** Validate a single partition's structured review JSON against its manifest contract. */
export function validatePartitionReviewOutput({
  lane,
  partition,
  entry,
  headSha,
  expectedCoverageMode,
}: ValidatePartitionReviewParams): PartitionValidationResult {
  const partitionLabel = `${lane} ${partition.partitionId}`;
  if (!entry?.data || typeof entry.data !== "object") {
    return failPartition(
      `${partitionLabel}: missing structured verdict artifact (credential legs failed or exhausted)`,
    );
  }
  const data = entry.data;
  if (data.head_sha !== headSha) {
    return failPartition(
      `${partitionLabel}: head_sha mismatch (${String(data.head_sha)} != ${headSha})`,
    );
  }
  if (data.coverage_mode !== expectedCoverageMode) {
    return failPartition(
      `${partitionLabel}: coverage_mode mismatch (${String(data.coverage_mode)} != ${expectedCoverageMode})`,
    );
  }

  const missing = unreviewedRequiredFiles(partition.requiredFilesReviewed, data.files_reviewed);
  if (missing.length > 0) {
    return failPartition(
      `${partitionLabel}: files_reviewed omitted ${missing.length} required file(s) (${missing.slice(0, 3).join(", ")})`,
    );
  }

  const verdict = String(data.verdict ?? "");
  const findings = Object.freeze(Array.isArray(data.findings) ? data.findings : []);
  if (!Object.hasOwn(LANE_VERDICT_PRIORITY[lane], verdict) || verdict === "fail") {
    if (lane === "security-review" && verdict === "fail") {
      return Object.freeze({
        ok: true,
        verdict: "fail",
        reason: `${partitionLabel}: security review reported fail`,
        findings,
      });
    }
    return failPartition(`${partitionLabel}: unexpected verdict '${verdict}'`);
  }
  if (verdict === "pass" && hasBlockingFinding(findings)) {
    return Object.freeze({
      ok: true,
      verdict: BLOCKED_PASS_VERDICT[lane],
      reason: `${partitionLabel}: passed despite error/critical findings`,
      findings,
    });
  }
  return Object.freeze({ ok: true, verdict, reason: "", findings });
}

export interface ReducePartitionLaneResult {
  readonly verdict: string;
  readonly missingPartitionIds: readonly string[];
  readonly hasNonMissingFailure: boolean;
}

/** Reduce per-partition verdicts for a single review lane. */
export function reducePartitionLane(params: {
  readonly lane: "code-review" | "security-review";
  readonly partitions: readonly IndexedPartitionContract[];
  readonly verdictsByPartition: Readonly<Record<string, PartitionVerdictEntry | null>>;
  readonly headSha: string;
  readonly expectedCoverageMode: CoverageMode;
  readonly failureReasons: string[];
  readonly findingsOut: ReviewFindingRecord[];
}): ReducePartitionLaneResult {
  const {
    lane,
    partitions,
    verdictsByPartition,
    headSha,
    expectedCoverageMode,
    failureReasons,
    findingsOut,
  } = params;
  if (partitions.length === 0) {
    failureReasons.push(`${lane}: no partitions present in summary`);
    return {
      verdict: "fail",
      missingPartitionIds: [],
      hasNonMissingFailure: true,
    };
  }
  const priorityTable = LANE_VERDICT_PRIORITY[lane];
  let worstPriority = 0;
  let laneVerdict = "skip";
  let hasNonMissingFailure = false;
  const missingPartitionIds: string[] = [];
  for (const partition of partitions) {
    const entry =
      verdictsByPartition[partition.partitionId] ?? verdictsByPartition[partition.id] ?? null;
    const isMissing = !entry?.data || typeof entry.data !== "object";
    if (isMissing) missingPartitionIds.push(partition.partitionId);
    const res = validatePartitionReviewOutput({
      lane,
      partition,
      entry,
      headSha,
      expectedCoverageMode,
    });
    if (!isMissing && res.verdict !== "pass") {
      hasNonMissingFailure = true;
    }
    if (res.reason) failureReasons.push(res.reason);
    findingsOut.push(...res.findings);
    const p = priorityTable[res.verdict] ?? priorityTable.fail ?? 4;
    if (p > worstPriority) {
      worstPriority = p;
      laneVerdict = res.verdict;
    }
  }
  return { verdict: laneVerdict, missingPartitionIds, hasNonMissingFailure };
}
