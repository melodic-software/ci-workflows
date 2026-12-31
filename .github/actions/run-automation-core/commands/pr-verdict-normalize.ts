import type {
  CodexCommentInput,
  CoverageMode,
  DegradationContextInput,
  OpenPrChangedFiles,
  SecurityReviewFileInput,
  StageLegOutcomeInput,
} from "#automation-core";

import { asRecord, readRecords } from "./auto-merge-snapshot.ts";
import { pickFields, readTrimmedString, toStrings } from "./payload.ts";

export { toStrings as toStringArray };

export type NormalizedPrFile = SecurityReviewFileInput & {
  readonly additions: number;
  readonly deletions: number;
  readonly changes: number;
};

function pickNullableStrings<K extends string>(
  record: Readonly<Record<string, unknown>>,
  names: readonly K[],
): { readonly [P in K]?: string | null } {
  const found = names.filter((name) => typeof record[name] === "string" || record[name] === null);
  return Object.fromEntries(found.map((name) => [name, record[name]])) as {
    [P in K]?: string | null;
  };
}

function readPrFile(rec: Readonly<Record<string, unknown>>): NormalizedPrFile | undefined {
  const filename = String(rec.filename ?? rec.path ?? "").trim();
  if (!filename) return undefined;
  const status = readTrimmedString(rec.status);
  const counts = pickFields(rec, "number", ["additions", "deletions", "changes"]);
  const { additions = 0, deletions = 0, changes = additions + deletions } = counts;
  return {
    filename,
    ...(status ? { status } : {}),
    additions,
    deletions,
    changes,
    ...pickNullableStrings(rec, ["oldFilename", "previousFilename"]),
    ...pickFields(rec, "string", ["oldMode", "newMode"]),
    ...pickFields(rec, "boolean", ["isBinary", "isSubmodule"]),
  };
}

export function normalizePrFiles(raw: unknown): readonly NormalizedPrFile[] {
  return readRecords(raw, readPrFile);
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
  return readRecords(raw, (rec) => {
    const leg = String(rec.leg ?? "").trim();
    if (!leg) return undefined;
    return {
      leg,
      ...pickFields(rec, "string", ["result", "failureClass", "laneClass"]),
      ...pickFields(rec, "boolean", ["handoff"]),
      ...pickFields(rec, "string", ["handoffReason", "resetsAt"]),
    };
  });
}

export function normalizeCodexComments(raw: unknown): readonly CodexCommentInput[] {
  return readRecords(raw, (rec) => {
    const user = asRecord(rec.user);
    return {
      ...pickFields(rec, "number", ["id"]),
      ...pickFields(rec, "string", ["id"]),
      ...(user ? { user: { id: user.id, login: user.login, type: user.type } } : {}),
      ...pickNullableStrings(rec, ["body"]),
      ...pickFields(rec, "string", ["created_at", "updated_at"]),
    };
  });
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
