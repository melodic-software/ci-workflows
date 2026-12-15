/**
 * Check log extraction and merge-group context formatting helpers for PR unblock.
 */

import { type CheckRunIR, isReviewVerdictCheck } from "#automation-core";

/**
 * Order the evidence for `elideCiLog`, which keeps error lines and the last lines:
 * failures, then the job log, then the other annotations on a single line, so that
 * they cannot take the places of the end of the log.
 */
export function extractRawLog(rec: Readonly<Record<string, unknown>>): string {
  const parts: string[] = [];
  if (typeof rec.excerpt === "string" && rec.excerpt) parts.push(rec.excerpt);
  if (typeof rec.logTail === "string" && rec.logTail) parts.push(rec.logTail);
  if (typeof rec.text === "string" && rec.text) parts.push(rec.text);
  if (typeof rec.summary === "string" && rec.summary) parts.push(rec.summary);
  const failures: string[] = [];
  const others: string[] = [];
  if (Array.isArray(rec.annotations)) {
    for (const ann of rec.annotations) {
      if (ann && typeof ann === "object" && "message" in ann) {
        const { annotation_level: level, message } = ann as {
          readonly annotation_level?: unknown;
          readonly message?: unknown;
        };
        const text = String(message ?? "");
        if (level === "failure") {
          failures.push(
            ...text
              .split(/\r?\n/u)
              .filter((line) => line.trim() !== "")
              .map((line) => `##[error]${line}`),
          );
        } else {
          others.push(text);
        }
      }
    }
  }
  parts.push(...failures);
  if (typeof rec.rawLog === "string" && rec.rawLog) parts.push(rec.rawLog);
  if (others.length > 0) {
    parts.push(
      `Other annotations: ${others.join(" | ")}`.replaceAll(/\s+/gu, " "),
    );
  }
  return parts.join("\n");
}

export function buildUnblockChecks(
  rawChecks: unknown,
  reviewOnHold = false,
): {
  readonly checks: readonly CheckRunIR[];
  readonly rawLogsByCheckName: Readonly<Record<string, string>>;
} {
  if (!Array.isArray(rawChecks)) {
    return { checks: [], rawLogsByCheckName: {} };
  }
  const checks: CheckRunIR[] = [];
  const rawLogsByCheckName: Record<string, string> = {};
  for (const item of rawChecks) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      continue;
    }
    const rec = item as Record<string, unknown>;
    const name = String(rec.name ?? "check");
    if (reviewOnHold && isReviewVerdictCheck(name)) continue;
    const conclusion = String(
      rec.state ?? rec.conclusion ?? "FAILURE",
    ).toUpperCase();
    const state: CheckRunIR["state"] =
      conclusion === "SUCCESS" ||
      conclusion === "SKIPPED" ||
      conclusion === "NEUTRAL" ||
      conclusion === "PENDING"
        ? conclusion
        : "FAILURE";
    const url =
      typeof (rec.url ?? rec.htmlUrl ?? rec.detailsUrl) === "string"
        ? String(rec.url ?? rec.htmlUrl ?? rec.detailsUrl)
        : undefined;
    const source: CheckRunIR["source"] =
      rec.source === "merge_group" || rec.source === "pr"
        ? rec.source
        : undefined;
    checks.push({
      name,
      kind: rec.kind === "code-review-gate" ? "code-review-gate" : "check",
      state,
      ...(url ? { url } : {}),
      ...(source !== undefined ? { source } : {}),
    });
    const log = extractRawLog(rec);
    if (log) {
      rawLogsByCheckName[name] = log;
    }
  }
  return { checks, rawLogsByCheckName };
}

export function buildMergeGroupExtraContext(input: {
  readonly triggerEvent: string;
  readonly failedRunId: string;
  readonly failedHeadSha: string;
  readonly mergeGroupBaseSha: string;
  readonly hasMergeGroupChecks: boolean;
}): string | undefined {
  const isMergeGroup =
    input.triggerEvent.toLowerCase() === "merge_group" ||
    input.hasMergeGroupChecks;
  if (!isMergeGroup) {
    return undefined;
  }
  const details: string[] = [];
  if (input.failedRunId) details.push(`run=${input.failedRunId}`);
  if (input.failedHeadSha)
    details.push(`mergeCommit=${input.failedHeadSha.slice(0, 12)}`);
  if (input.mergeGroupBaseSha)
    details.push(`base=${input.mergeGroupBaseSha.slice(0, 12)}`);
  const meta = details.length > 0 ? ` (${details.join(", ")})` : "";
  return `Triggered from a merge_group failure${meta}. Failing checks tagged source: merge_group come from the merge queue test merge.`;
}
