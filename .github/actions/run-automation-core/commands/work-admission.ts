import {
  ADMISSION_SOURCE_WORK_STATUS,
  type AdmissionCandidateInput,
  type AdmissionOpenPrInput,
  asWorkItemId,
  evaluateWorkAdmission,
} from "#automation-core";

import type { CommandExecutionContext, CommandResult } from "./batch.ts";
import { loadWorkspaceConfig, readOptionalPayload } from "./shared.ts";
import {
  candidateWorkItemId,
  normalizeActiveWork,
  normalizeClaimedWorkIds,
  normalizeOpenWorkPrs,
  normalizeWipCandidates,
  toStringArray,
} from "./work-wip-normalize.ts";

function parseSubIssuesSummary(raw: unknown): { total: number; completed: number } | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as { total?: unknown; completed?: unknown };
  if (typeof rec.total !== "number") return undefined;
  return {
    total: rec.total,
    completed: typeof rec.completed === "number" ? rec.completed : 0,
  };
}

function enrichSingleCandidate(
  base: AdmissionCandidateInput,
  raw: Record<string, unknown> | undefined,
): AdmissionCandidateInput {
  const blockedByIds = toStringArray(raw?.blockedByIds).map((id) => asWorkItemId(id));
  const targets = toStringArray(raw?.targets);
  const cooldownUntilIso =
    typeof raw?.cooldownUntilIso === "string" && raw.cooldownUntilIso.trim() !== ""
      ? raw.cooldownUntilIso.trim()
      : undefined;
  const subIssuesSummary = parseSubIssuesSummary(raw?.subIssuesSummary);
  return {
    ...base,
    ...(blockedByIds.length > 0 ? { blockedByIds } : {}),
    ...(targets.length > 0 ? { targets } : {}),
    ...(cooldownUntilIso === undefined ? {} : { cooldownUntilIso }),
    ...(subIssuesSummary === undefined ? {} : { subIssuesSummary }),
  };
}

function enrichCandidates(rawCandidates: unknown): readonly AdmissionCandidateInput[] {
  const baseList = normalizeWipCandidates(rawCandidates);
  if (!Array.isArray(rawCandidates)) return baseList;
  const rawById = new Map<string, Record<string, unknown>>();
  for (const entry of rawCandidates) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const workItemId = candidateWorkItemId(rec);
    if (workItemId !== undefined) rawById.set(workItemId, rec);
  }
  return baseList.map((base) => enrichSingleCandidate(base, rawById.get(base.workItemId)));
}

function toAdmissionPrs(raw: unknown): readonly AdmissionOpenPrInput[] {
  return normalizeOpenWorkPrs(raw).map((pr) => ({
    prNumber: pr.number,
    headRef: pr.headRefName,
    ...(pr.authorLogin === undefined ? {} : { authorLogin: pr.authorLogin }),
    ...(pr.body === undefined ? {} : { body: pr.body }),
    ...(pr.slotId === undefined ? {} : { slotId: pr.slotId }),
    ...(pr.workItemId === undefined ? {} : { workItemIds: [pr.workItemId] }),
  }));
}

function handleAdmitWorkItems(ctx: CommandExecutionContext): CommandResult {
  const payload = readOptionalPayload(ctx.payloadFile, ctx.payload);
  const { config } = loadWorkspaceConfig(ctx);
  const conwip =
    payload.conwip && typeof payload.conwip === "object" && !Array.isArray(payload.conwip)
      ? (payload.conwip as Record<string, unknown>)
      : {};
  const statusField =
    typeof payload.statusField === "string" && payload.statusField.trim() !== ""
      ? payload.statusField.trim()
      : config.workTracking.statusField;
  const policy = {
    enabled: typeof conwip.enabled === "boolean" ? conwip.enabled : config.workAdmission.enabled,
    lowWater:
      typeof conwip.lowWater === "number" && Number.isFinite(conwip.lowWater)
        ? conwip.lowWater
        : config.workAdmission.lowWater,
    highWater:
      typeof conwip.highWater === "number" && Number.isFinite(conwip.highWater)
        ? conwip.highWater
        : config.workAdmission.highWater,
    bypassTags: Array.isArray(conwip.bypassTags)
      ? toStringArray(conwip.bypassTags)
      : config.workAdmission.bypassTags,
    scopeMemoryPaths: config.workAdmission.scopeMemoryPaths,
    statusField,
    requiredWorkStatus: ADMISSION_SOURCE_WORK_STATUS,
  };
  const maxConcurrent =
    typeof payload.maxConcurrent === "number" &&
    Number.isFinite(payload.maxConcurrent) &&
    payload.maxConcurrent > 0
      ? payload.maxConcurrent
      : undefined;
  const targetsFilter = toStringArray(payload.targetsFilter ?? payload.targets);
  const scopeFilter =
    typeof payload.scopeFilter === "string"
      ? payload.scopeFilter.trim()
      : typeof payload.scope === "string"
        ? payload.scope.trim()
        : "";
  const result = evaluateWorkAdmission({
    policy,
    readyLabels: [ADMISSION_SOURCE_WORK_STATUS],
    candidates: enrichCandidates(payload.candidates),
    openPullRequests: toAdmissionPrs(payload.openPullRequests),
    repository: process.env.GITHUB_REPOSITORY,
    ...(Array.isArray(payload.activeWork)
      ? { activeWork: normalizeActiveWork(payload.activeWork) }
      : {}),
    ...(Array.isArray(payload.claimedIssues)
      ? { claimedWorkItemIds: normalizeClaimedWorkIds(payload.claimedIssues) }
      : {}),
    ...(maxConcurrent === undefined ? {} : { maxConcurrent }),
    ...(targetsFilter.length > 0 ? { targetsFilter } : {}),
    ...(scopeFilter === "" ? {} : { scopeFilter }),
    ...(typeof payload.nowIso === "string" ? { nowIso: payload.nowIso } : {}),
  });
  const first = result.admitted[0];
  const primaryReason =
    first?.reasonCode ?? result.decisions[0]?.reasonCode ?? "missing-ready-status";
  return {
    outputs: {
      "result-json": JSON.stringify(result),
      "admitted-issue": first ? String(first.workItemId) : "",
      "slot-id": first?.slotId ?? "",
      "work-admission-state": result.band,
      "reason-code": primaryReason,
      "admitted-count": String(result.admitted.length),
      "deferred-count": String(result.countsByState["deferred-conwip"]),
      "blocked-count": String(result.countsByState["blocked-dependency"]),
      "admitted-ids": JSON.stringify(result.admittedWorkItemIds),
    },
    summaryMarkdown: result.summaryMarkdown,
  };
}

export const ADMISSION_COMMANDS: readonly [
  string,
  (ctx: CommandExecutionContext) => CommandResult,
][] = [["admit-work-items", handleAdmitWorkItems]];
