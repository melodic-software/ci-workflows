import {
  type ActiveWipWorkEntry,
  asWorkItemId,
  type OpenWorkPullRequestInfo,
  type WipCandidateWorkItem,
  type WorkItemId,
} from "#automation-core";

import { toNonEmptyStrings } from "./payload.ts";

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
  if (!Array.isArray(raw)) return [];
  const list: WipCandidateWorkItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const workItemId = candidateWorkItemId(rec);
    if (workItemId === undefined) continue;
    const priority = normalizePriority(rec.priority);
    list.push({
      workItemId,
      state: String(rec.state ?? "open").toLowerCase() === "closed" ? "closed" : "open",
      labels: toNonEmptyStrings(rec.labels),
      ...(typeof rec.workStatus === "string" && rec.workStatus.trim() !== ""
        ? { workStatus: rec.workStatus.trim() }
        : {}),
      ...(typeof rec.size === "string" && rec.size.trim() !== "" ? { size: rec.size.trim() } : {}),
      ...(typeof rec.ready === "boolean" ? { ready: rec.ready } : {}),
      ...(typeof rec.explicitManualDispatch === "boolean"
        ? { explicitManualDispatch: rec.explicitManualDispatch }
        : {}),
      ...(priority === undefined ? {} : { priority }),
      ...(typeof rec.blockedByCount === "number" && Number.isFinite(rec.blockedByCount)
        ? { blockedByCount: rec.blockedByCount }
        : {}),
      ...(typeof rec.openSubIssuesCount === "number" && Number.isFinite(rec.openSubIssuesCount)
        ? { openSubIssuesCount: rec.openSubIssuesCount }
        : {}),
      alreadyClaimed: Boolean(rec.alreadyClaimed),
      activePullRequestExists: Boolean(rec.activePullRequestExists),
    });
  }
  return list;
}

export function normalizeOpenWorkPrs(raw: unknown): readonly OpenWorkPullRequestInfo[] {
  if (!Array.isArray(raw)) return [];
  const list: OpenWorkPullRequestInfo[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const workItemId = toWorkItemId(rec.workItemId ?? rec.issueNumber);
    list.push({
      number: Number(rec.number ?? 0),
      headRefName: String(rec.headRefName ?? rec.headRef ?? ""),
      ...(typeof rec.body === "string" ? { body: rec.body } : {}),
      ...(typeof rec.authorLogin === "string" && rec.authorLogin
        ? { authorLogin: rec.authorLogin }
        : {}),
      ...(typeof rec.authorType === "string" && rec.authorType
        ? { authorType: rec.authorType }
        : {}),
      ...(typeof rec.slotId === "string" && rec.slotId ? { slotId: rec.slotId } : {}),
      ...(workItemId === undefined ? {} : { workItemId }),
      isDraft: Boolean(rec.isDraft),
    });
  }
  return list;
}

export function normalizeActiveWork(raw: unknown): readonly ActiveWipWorkEntry[] {
  if (!Array.isArray(raw)) return [];
  const list: ActiveWipWorkEntry[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const workItemId = toWorkItemId(rec.workItemId);
    const issueNum =
      typeof rec.issueNumber === "number" && Number.isInteger(rec.issueNumber)
        ? rec.issueNumber
        : undefined;
    const slotId =
      typeof rec.slotId === "string" && rec.slotId.trim() !== "" ? rec.slotId.trim() : undefined;
    list.push({
      ...(workItemId === undefined ? {} : { workItemId }),
      ...(issueNum === undefined ? {} : { issueNumber: issueNum }),
      ...(slotId === undefined ? {} : { slotId }),
    });
  }
  return list;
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
