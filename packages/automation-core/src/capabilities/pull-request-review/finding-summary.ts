/**
 * Pure builder for the bounded findings list that the pipeline publishes.
 * Zero Node builtins, zero I/O.
 */

import { redactSensitiveTokens } from "#shared/runtime/token-redaction.ts";
import { utf8ByteLength } from "#shared/runtime/utf8.ts";
import type {
  ReducedFindingSummary,
  ReviewFindingRecord,
} from "./verdict-types.ts";

const MAX_FINDINGS = 50;
/** `maxLength` of `message`, `suggestion` and `remediation` in the review schemas. */
const MAX_FINDING_TEXT_LENGTH = 600;
/** `maxLength` of `path` in the review schemas. */
const MAX_FINDING_PATH_LENGTH = 256;
/**
 * The reduced verdict reaches the publish steps as one environment variable, and
 * Linux refuses to start a process when a single variable exceeds 128 KiB.
 */
const MAX_SUMMARY_JSON_BYTES = 90_000;
const CUT_MARKER = " (cut)";
const SEVERITY_RANK: Readonly<Record<string, number>> = Object.freeze({
  critical: 0,
  error: 1,
  warning: 2,
  info: 3,
});
const UNKNOWN_SEVERITY_RANK = 4;

/** Redact, then cut by code point, as JSON Schema counts `maxLength`, and mark the cut. */
function boundFindingText(
  value: unknown,
  maxLength = MAX_FINDING_TEXT_LENGTH,
): string {
  const text = redactSensitiveTokens(String(value ?? ""));
  const codePoints = Array.from(text);
  if (codePoints.length <= maxLength) return text;
  const kept = codePoints.slice(0, maxLength - CUT_MARKER.length);
  return `${kept.join("")}${CUT_MARKER}`;
}

function summarizeFinding(
  lane: "security" | "code",
  finding: ReviewFindingRecord | null | undefined,
): ReducedFindingSummary {
  return Object.freeze({
    lane,
    severity: String(finding?.severity ?? "info"),
    path: boundFindingText(finding?.path, MAX_FINDING_PATH_LENGTH),
    line:
      typeof finding?.line === "number" && Number.isFinite(finding.line)
        ? finding.line
        : 0,
    message: boundFindingText(finding?.message),
    action: boundFindingText(finding?.remediation ?? finding?.suggestion),
  });
}

function severityRank(severity: string): number {
  return SEVERITY_RANK[severity] ?? UNKNOWN_SEVERITY_RANK;
}

function compareFindingSummaries(
  a: ReducedFindingSummary,
  b: ReducedFindingSummary,
): number {
  const sDiff = severityRank(a.severity) - severityRank(b.severity);
  if (sDiff !== 0) return sDiff;
  if (a.lane !== b.lane) return a.lane === "security" ? -1 : 1;
  const pDiff = a.path.localeCompare(b.path);
  return pDiff === 0 ? a.line - b.line : pDiff;
}

/** Summarize all findings, worst first, within the count and size limits. */
export function summarizeFindings(
  securityFindings: readonly ReviewFindingRecord[],
  codeFindings: readonly ReviewFindingRecord[],
): readonly ReducedFindingSummary[] {
  const ranked = [
    ...securityFindings.map((f) => summarizeFinding("security", f)),
    ...codeFindings.map((f) => summarizeFinding("code", f)),
  ]
    .sort(compareFindingSummaries)
    .slice(0, MAX_FINDINGS);
  const kept: ReducedFindingSummary[] = [];
  let bytes = 0;
  for (const finding of ranked) {
    bytes += utf8ByteLength(JSON.stringify(finding)) + 1;
    if (bytes > MAX_SUMMARY_JSON_BYTES) break;
    kept.push(finding);
  }
  return Object.freeze(kept);
}
