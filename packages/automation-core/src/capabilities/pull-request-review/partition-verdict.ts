import { hasBlockingFinding } from "./semantic-classifier-routing.ts";
import type {
  CoverageMode,
  IndexedPartitionContract,
  PartitionReviewPayload,
  PartitionValidationResult,
  PartitionVerdictEntry,
  ReviewFindingRecord,
  ValidatePartitionReviewParams,
} from "./verdict-types.ts";

const STAGE_VERDICT_PRIORITY: Readonly<
  Record<ValidatePartitionReviewParams["stage"], Readonly<Record<string, number>>>
> = Object.freeze({
  "code-review": Object.freeze({ fail: 4, "changes-requested": 3, escalate: 2, pass: 1 }),
  "security-review": Object.freeze({ fail: 3, escalate: 2, pass: 1 }),
});

const BLOCKED_PASS_VERDICT = Object.freeze({
  "code-review": "changes-requested",
  "security-review": "fail",
});

const FINDING_TEXT_FIELDS = new Set(["title", "message", "fix", "suggestion", "remediation"]);
const PLACEHOLDERS = new Set(["", "placeholder", "todo", "tbd", "na", "fixme"]);

function hasInvalidFindingText(finding: ReviewFindingRecord): boolean {
  if (typeof finding?.message !== "string") return true;
  return Object.entries(finding).some(
    ([field, value]) =>
      FINDING_TEXT_FIELDS.has(field) &&
      (typeof value !== "string" ||
        PLACEHOLDERS.has(value.toLowerCase().replaceAll(/[^\p{L}\p{N}]/gu, ""))),
  );
}

export function normalizeReviewedPath(p: unknown): string {
  return String(p ?? "")
    .trim()
    .replace(/^\.\//u, "")
    .replaceAll("\\", "/");
}

function failPartition(
  reason: string,
  findings: readonly ReviewFindingRecord[] = [],
): PartitionValidationResult {
  return Object.freeze({ ok: false, verdict: "fail", reason, findings: Object.freeze(findings) });
}

function checkPartitionBinding(
  data: PartitionReviewPayload,
  partitionLabel: string,
  expectedHeadSha: string,
  expectedCoverageMode: string,
  expectedPartitionId: string,
): PartitionValidationResult | null {
  if (data.head_sha !== expectedHeadSha) {
    return failPartition(
      `${partitionLabel}: head_sha mismatch (${String(data.head_sha)} != ${expectedHeadSha})`,
    );
  }
  if (data.coverage_mode !== expectedCoverageMode) {
    return failPartition(
      `${partitionLabel}: coverage_mode mismatch (${String(data.coverage_mode)} != ${expectedCoverageMode})`,
    );
  }
  if (typeof data.partition_id !== "string" || data.partition_id.trim() === "") {
    return failPartition(
      `${partitionLabel}: missing partition_id (expected ${expectedPartitionId})`,
    );
  }
  if (data.partition_id.trim() !== expectedPartitionId) {
    return failPartition(
      `${partitionLabel}: partition_id mismatch (${data.partition_id.trim()} != ${expectedPartitionId})`,
    );
  }
  return null;
}

export function validatePartitionReviewOutput({
  stage,
  partition,
  entry,
  headSha,
  expectedCoverageMode,
}: ValidatePartitionReviewParams): PartitionValidationResult {
  const partitionLabel = `${stage} ${partition.partitionId}`;
  if (!entry?.data || typeof entry.data !== "object") {
    return failPartition(
      `${partitionLabel}: missing structured verdict artifact (credential legs failed or exhausted)`,
    );
  }
  const data = entry.data;
  const bindingFailure = checkPartitionBinding(
    data,
    partitionLabel,
    headSha,
    expectedCoverageMode,
    partition.partitionId,
  );
  if (bindingFailure !== null) return bindingFailure;

  const verdict = String(data.verdict ?? "");
  const findings = Object.freeze(Array.isArray(data.findings) ? data.findings : []);
  const invalid = findings.findIndex(hasInvalidFindingText);
  if (invalid !== -1) {
    return failPartition(
      `${partitionLabel}: findings[${invalid}] has empty or placeholder text`,
      findings.filter((finding) => !hasInvalidFindingText(finding)),
    );
  }
  if (!Object.hasOwn(STAGE_VERDICT_PRIORITY[stage], verdict) || verdict === "fail") {
    if (stage === "security-review" && verdict === "fail") {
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
      verdict: BLOCKED_PASS_VERDICT[stage],
      reason: `${partitionLabel}: passed despite error/critical findings`,
      findings,
    });
  }
  return Object.freeze({ ok: true, verdict, reason: "", findings });
}

export interface ReducePartitionLaneResult {
  readonly verdict: string;
  readonly reportedVerdict: string;
  readonly missingPartitionIds: readonly string[];
  readonly hasNonMissingFailure: boolean;
}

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
      reportedVerdict: "skip",
      missingPartitionIds: [],
      hasNonMissingFailure: true,
    };
  }
  const priorityTable = STAGE_VERDICT_PRIORITY[lane];
  const worst = (verdicts: readonly string[]) =>
    verdicts.reduce(
      (worse, verdict) =>
        (priorityTable[verdict] ?? 0) > (priorityTable[worse] ?? 0) ? verdict : worse,
      "skip",
    );
  const reported: string[] = [];
  const missingPartitionIds: string[] = [];
  for (const partition of partitions) {
    const entry =
      verdictsByPartition[partition.partitionId] ?? verdictsByPartition[partition.id] ?? null;
    const isMissing = !entry?.data || typeof entry.data !== "object";
    if (isMissing) missingPartitionIds.push(partition.partitionId);
    const res = validatePartitionReviewOutput({
      stage: lane,
      partition,
      entry,
      headSha,
      expectedCoverageMode,
    });
    if (!isMissing) reported.push(res.verdict);
    if (res.reason) failureReasons.push(res.reason);
    findingsOut.push(...res.findings);
  }
  const reportedVerdict = worst(reported);
  return {
    verdict: missingPartitionIds.length > 0 ? "fail" : reportedVerdict,
    reportedVerdict,
    missingPartitionIds,
    hasNonMissingFailure: reported.some((verdict) => verdict !== "pass"),
  };
}
