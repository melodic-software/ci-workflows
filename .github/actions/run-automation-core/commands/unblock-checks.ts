import { type CheckRunIR, isReviewVerdictCheck } from "#automation-core";
import { omitUndefined } from "#automation-core/types";

import { readRecords, toCheckState } from "./auto-merge-snapshot.ts";
import { nonEmptyString } from "./payload.ts";

function splitAnnotations(raw: unknown) {
  const failures: string[] = [];
  const others: string[] = [];
  for (const annotation of Array.isArray(raw) ? raw : []) {
    if (!annotation || typeof annotation !== "object" || !("message" in annotation)) continue;
    const texts = annotation.annotation_level === "failure" ? failures : others;
    texts.push(String(annotation.message ?? ""));
  }
  return { failures, others };
}

function extractRawLog(rec: Readonly<Record<string, unknown>>): string {
  const { failures, others } = splitAnnotations(rec.annotations);
  const failureLines = failures
    .flatMap((text) => text.split(/\r?\n/u))
    .filter((line) => line.trim() !== "")
    .map((line) => `##[error]${line}`);
  const oneLineToSpareTheLogTail = `Other annotations: ${others.join(" | ")}`.replaceAll(
    /\s+/gu,
    " ",
  );
  return [
    rec.excerpt,
    rec.logTail,
    rec.text,
    rec.summary,
    failureLines.join("\n"),
    rec.rawLog,
    others.length > 0 ? oneLineToSpareTheLogTail : "",
  ]
    .filter((part) => typeof part === "string" && part !== "")
    .join("\n");
}

function toCheckSource(raw: unknown): CheckRunIR["source"] {
  return raw === "merge_group" || raw === "pr" ? raw : undefined;
}

function toUnblockCheck(rec: Readonly<Record<string, unknown>>): CheckRunIR {
  return {
    name: String(rec.name ?? "check"),
    kind: rec.kind === "code-review-gate" ? "code-review-gate" : "check",
    state: toCheckState(rec.state ?? rec.conclusion),
    ...omitUndefined({
      url: nonEmptyString(rec.url ?? rec.htmlUrl ?? rec.detailsUrl),
      source: toCheckSource(rec.source),
    }),
  };
}

export function buildUnblockChecks(
  rawChecks: unknown,
  reviewOnHold = false,
): {
  readonly checks: readonly CheckRunIR[];
  readonly rawLogsByCheckName: Readonly<Record<string, string>>;
} {
  const entries = readRecords(rawChecks, (rec) => {
    const check = toUnblockCheck(rec);
    if (reviewOnHold && isReviewVerdictCheck(check.name)) return undefined;
    return { check, log: extractRawLog(rec) };
  });
  return {
    checks: entries.map(({ check }) => check),
    rawLogsByCheckName: Object.fromEntries(
      entries.filter(({ log }) => log !== "").map(({ check, log }) => [check.name, log]),
    ),
  };
}

interface MergeGroupTrigger {
  readonly triggerEvent: string;
  readonly failedRunId: string;
  readonly failedHeadSha: string;
  readonly mergeGroupBaseSha: string;
  readonly hasMergeGroupChecks: boolean;
}

function describeMergeGroup(input: MergeGroupTrigger): string | undefined {
  const isMergeGroup =
    input.triggerEvent.toLowerCase() === "merge_group" || input.hasMergeGroupChecks;
  if (!isMergeGroup) {
    return undefined;
  }
  const details: string[] = [];
  if (input.failedRunId) details.push(`run=${input.failedRunId}`);
  if (input.failedHeadSha) details.push(`mergeCommit=${input.failedHeadSha.slice(0, 12)}`);
  if (input.mergeGroupBaseSha) details.push(`base=${input.mergeGroupBaseSha.slice(0, 12)}`);
  const meta = details.length > 0 ? ` (${details.join(", ")})` : "";
  return `Triggered from a merge_group failure${meta}. Failing checks tagged source: merge_group come from the merge queue's test merge of this pull request with the newest base branch and any pull requests ahead of it, so the cause can be outside this pull request.`;
}

export function buildExtraContext({
  hasUnreadThreads,
  ...trigger
}: MergeGroupTrigger & { readonly hasUnreadThreads: boolean }): string {
  return [
    describeMergeGroup(trigger),
    hasUnreadThreads
      ? "Not all review threads of this pull request could be read. Threads that are missing here can still be open."
      : undefined,
  ]
    .filter((note) => note !== undefined)
    .join("\n\n");
}
