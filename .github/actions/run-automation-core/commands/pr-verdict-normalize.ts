import type {
  CodexCommentInput,
  CodexFallbackInput,
  CoverageMode,
  DegradationContextInput,
  OpenPrChangedFiles,
  SecurityReviewFileInput,
  StageLegOutcomeInput,
} from "#automation-core";

import { asRecord } from "./auto-merge-snapshot.ts";
import { toStrings } from "./payload.ts";

export { toStrings as toStringArray };

export type NormalizedPrFile = SecurityReviewFileInput & {
  readonly additions: number;
  readonly deletions: number;
  readonly changes: number;
};

export function normalizePrFiles(raw: unknown): readonly NormalizedPrFile[] {
  if (!Array.isArray(raw)) return [];
  const files: NormalizedPrFile[] = [];
  for (const entry of raw) {
    const rec = asRecord(entry);
    if (rec === null) continue;
    const filename = String(rec.filename ?? rec.path ?? "").trim();
    if (!filename) continue;
    const additions = typeof rec.additions === "number" ? rec.additions : 0;
    const deletions = typeof rec.deletions === "number" ? rec.deletions : 0;
    const changes = typeof rec.changes === "number" ? rec.changes : additions + deletions;
    files.push({
      filename,
      ...(typeof rec.status === "string" && rec.status.trim() !== ""
        ? { status: rec.status.trim() }
        : {}),
      additions,
      deletions,
      changes,
      ...(typeof rec.oldFilename === "string" || rec.oldFilename === null
        ? { oldFilename: rec.oldFilename }
        : {}),
      ...(typeof rec.previousFilename === "string" || rec.previousFilename === null
        ? { previousFilename: rec.previousFilename }
        : {}),
      ...(typeof rec.oldMode === "string" ? { oldMode: rec.oldMode } : {}),
      ...(typeof rec.newMode === "string" ? { newMode: rec.newMode } : {}),
      ...(typeof rec.isBinary === "boolean" ? { isBinary: rec.isBinary } : {}),
      ...(typeof rec.isSubmodule === "boolean" ? { isSubmodule: rec.isSubmodule } : {}),
    });
  }
  return files;
}

export function normalizeOpenPrList(raw: unknown): readonly OpenPrChangedFiles[] {
  if (!Array.isArray(raw)) return [];
  const list: OpenPrChangedFiles[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (rec === null) continue;
    list.push({
      prNumber: Number(rec.prNumber ?? rec.number ?? 0),
      ...(typeof (rec.headBranch ?? rec.headRef) === "string"
        ? { headBranch: String(rec.headBranch ?? rec.headRef) }
        : {}),
      ...(typeof rec.title === "string" ? { title: rec.title } : {}),
      changedFiles: toStrings(rec.changedFiles ?? rec.files),
    });
  }
  return list;
}

export function normalizeLegOutcomes(raw: unknown): readonly StageLegOutcomeInput[] {
  if (!Array.isArray(raw)) return [];
  const list: StageLegOutcomeInput[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (rec === null) continue;
    const leg = String(rec.leg ?? "").trim();
    if (!leg) continue;
    list.push({
      leg,
      ...(typeof rec.result === "string" ? { result: rec.result } : {}),
      ...(typeof rec.failureClass === "string" ? { failureClass: rec.failureClass } : {}),
      ...(typeof rec.laneClass === "string" ? { laneClass: rec.laneClass } : {}),
      ...(typeof rec.handoff === "boolean" ? { handoff: rec.handoff } : {}),
      ...(typeof rec.handoffReason === "string" ? { handoffReason: rec.handoffReason } : {}),
    });
  }
  return list;
}

export function normalizeCodexComments(raw: unknown): readonly CodexCommentInput[] {
  if (!Array.isArray(raw)) return [];
  const list: CodexCommentInput[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (rec === null) continue;
    const userObj = asRecord(rec.user);
    list.push({
      ...(typeof rec.id === "number" || typeof rec.id === "string" ? { id: rec.id } : {}),
      ...(userObj
        ? {
            user: {
              id: userObj.id,
              login: userObj.login,
              type: userObj.type,
            },
          }
        : {}),
      ...(typeof rec.body === "string" || rec.body === null ? { body: rec.body } : {}),
      ...(typeof rec.created_at === "string" ? { created_at: rec.created_at } : {}),
      ...(typeof rec.updated_at === "string" ? { updated_at: rec.updated_at } : {}),
    });
  }
  return list;
}

export function toCoverageMode(raw: unknown): CoverageMode {
  if (raw === "partitioned" || raw === "risk-prioritized") return raw;
  return "full";
}

export function toFailureClassMap(
  base: Readonly<Record<string, string | null>>,
  override: unknown,
): Readonly<Record<string, string | null>> {
  if (!override || typeof override !== "object" || Array.isArray(override)) {
    return base;
  }
  const merged: Record<string, string | null> = { ...base };
  for (const [k, v] of Object.entries(override as Record<string, unknown>)) {
    merged[k] = typeof v === "string" || v === null ? v : null;
  }
  return merged;
}

export function readReviewLaneFlags(
  payload: Readonly<Record<string, unknown>>,
): Pick<CodexFallbackInput, "codeLaneDisabled" | "securityLaneDisabled"> {
  const fallback = asRecord(payload.codexFallback);
  return {
    codeLaneDisabled: Boolean(fallback?.codeClaudeDisabled ?? payload.codeClaudeDisabled),
    securityLaneDisabled: Boolean(
      fallback?.securityClaudeDisabled ?? payload.securityClaudeDisabled,
    ),
  };
}

export function buildDegradationInput(
  payload: Readonly<Record<string, unknown>>,
): DegradationContextInput | undefined {
  const rawDeg = asRecord(payload.degradation) ?? {};
  const hasAny =
    payload.degradation !== undefined ||
    payload.isSameRepo !== undefined ||
    payload.automationOff !== undefined ||
    payload.automationLanesOff !== undefined ||
    payload.codeReviewDisabled !== undefined ||
    payload.securityReviewDisabled !== undefined ||
    payload.codeProviderDisabled !== undefined ||
    payload.securityProviderDisabled !== undefined ||
    payload.specProviderDisabled !== undefined ||
    payload.codexProviderDisabled !== undefined ||
    Array.isArray(payload.specLegOutcomes);
  if (!hasAny) return undefined;
  return {
    isSameRepo: Boolean(rawDeg.isSameRepo ?? payload.isSameRepo),
    automationDisabled: Boolean(
      rawDeg.automationDisabled ??
        rawDeg.automationOff ??
        rawDeg.automationLanesOff ??
        payload.automationDisabled ??
        payload.automationOff ??
        payload.automationLanesOff,
    ),
    codeReviewDisabled: Boolean(rawDeg.codeReviewDisabled ?? payload.codeReviewDisabled),
    securityReviewDisabled: Boolean(
      rawDeg.securityReviewDisabled ?? payload.securityReviewDisabled,
    ),
    codeProviderDisabled: Boolean(rawDeg.codeProviderDisabled ?? payload.codeProviderDisabled),
    securityProviderDisabled: Boolean(
      rawDeg.securityProviderDisabled ?? payload.securityProviderDisabled,
    ),
    specProviderDisabled: Boolean(rawDeg.specProviderDisabled ?? payload.specProviderDisabled),
    codexProviderDisabled: Boolean(rawDeg.codexProviderDisabled ?? payload.codexProviderDisabled),
    specLegOutcomes: normalizeLegOutcomes(rawDeg.specLegOutcomes ?? payload.specLegOutcomes),
  };
}

export function buildCodexAdvisoryInput(
  payload: Record<string, unknown>,
  expectedBotUserId: number,
) {
  const advisory = asRecord(payload.codexAdvisoryReceipt);
  return {
    codexAdvisoryEnabled: !(
      typeof payload.codexAdvisoryEnabled === "boolean" && !payload.codexAdvisoryEnabled
    ),
    codexAdvisoryReceipt: advisory
      ? {
          comments: normalizeCodexComments(advisory.comments),
          expectedBotUserId,
          baseChangedAt: typeof advisory.baseChangedAt === "string" ? advisory.baseChangedAt : null,
        }
      : undefined,
  };
}
