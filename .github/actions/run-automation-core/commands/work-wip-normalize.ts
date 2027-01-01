import {
  type ActiveWipWorkEntry,
  asWorkItemId,
  type OpenWorkPullRequest,
  type WipCandidateWorkItem,
  type WorkItemId,
} from "#automation-core";
import { omitUndefined } from "#automation-core/types";

import { readRecords } from "./auto-merge-snapshot.ts";
import { nonEmptyString, pickFields, readTrimmedString, toNonEmptyStrings } from "./payload.ts";
import { optionalFiniteNumber } from "./telemetry-helpers.ts";

export { toNonEmptyStrings as toStringArray };

function toWorkItemId(raw: unknown): WorkItemId | undefined {
  const text = String(raw ?? "");
  return text.trim() === "" ? undefined : asWorkItemId(text);
}

export function candidateWorkItemId(
  rec: Readonly<Record<string, unknown>>,
): WorkItemId | undefined {
  return toWorkItemId(rec.workItemId ?? rec.number ?? rec.id);
}

function normalizePriority(raw: unknown): WipCandidateWorkItem["priority"] | undefined {
  if (typeof raw !== "string") return undefined;
  const lower = raw.trim().toLowerCase();
  if (
    lower === "critical" ||
    lower === "high" ||
    lower === "medium" ||
    lower === "low" ||
    lower === "none"
  ) {
    return lower;
  }
  return undefined;
}

export function normalizeWipCandidates(raw: unknown): readonly WipCandidateWorkItem[] {
  return readRecords(raw, (rec) => {
    const workItemId = candidateWorkItemId(rec);
    if (workItemId === undefined) return undefined;
    return {
      workItemId,
      state: String(rec.state ?? "open").toLowerCase() === "closed" ? "closed" : "open",
      labels: toNonEmptyStrings(rec.labels),
      ...omitUndefined({
        workStatus: readTrimmedString(rec.workStatus) || undefined,
        size: readTrimmedString(rec.size) || undefined,
      }),
      ...pickFields(rec, "boolean", ["ready", "explicitManualDispatch"]),
      ...omitUndefined({
        priority: normalizePriority(rec.priority),
        blockedByCount: optionalFiniteNumber(rec.blockedByCount),
        openSubIssuesCount: optionalFiniteNumber(rec.openSubIssuesCount),
      }),
      alreadyClaimed: Boolean(rec.alreadyClaimed),
      activePullRequestExists: Boolean(rec.activePullRequestExists),
    };
  });
}

export function normalizeOpenWorkPrs(raw: unknown): readonly OpenWorkPullRequest[] {
  return readRecords(raw, (rec) => ({
    number: Number(rec.number ?? 0),
    headRefName: String(rec.headRefName ?? rec.headRef ?? ""),
    ...pickFields(rec, "string", ["body"]),
    ...omitUndefined({
      authorLogin: nonEmptyString(rec.authorLogin),
      authorType: nonEmptyString(rec.authorType),
      slotId: nonEmptyString(rec.slotId),
      workItemId: toWorkItemId(rec.workItemId ?? rec.issueNumber),
      workItemIds: Array.isArray(rec.workItemIds)
        ? normalizeClaimedWorkIds(rec.workItemIds)
        : undefined,
    }),
    isDraft: Boolean(rec.isDraft),
  }));
}

export function normalizeActiveWork(raw: unknown): readonly ActiveWipWorkEntry[] {
  return readRecords(raw, (rec) =>
    omitUndefined({
      workItemId: toWorkItemId(rec.workItemId),
      issueNumber: Number.isInteger(rec.issueNumber) ? Number(rec.issueNumber) : undefined,
      slotId: readTrimmedString(rec.slotId) || undefined,
    }),
  );
}

export function normalizeClaimedWorkIds(raw: unknown): readonly WorkItemId[] {
  if (!Array.isArray(raw)) return [];
  const list: WorkItemId[] = [];
  for (const entry of raw) {
    if (typeof entry === "number" && Number.isInteger(entry) && entry > 0) {
      list.push(asWorkItemId(String(entry)));
    } else if (typeof entry === "string" && entry.trim() !== "") {
      list.push(asWorkItemId(entry.trim()));
    }
  }
  return list;
}
