/**
 * Pure ISO-8601 `since` cutover timestamp helpers for `slices/daemon` telemetry collectors.
 */

export interface SinceCutoff {
  readonly iso: string;
  readonly ms: number;
}

/**
 * Parse an optional ISO-8601 cutover timestamp (`since`) into canonical ISO + epoch ms.
 * Returns `null` when omitted or blank; throws `RangeError` on unparsable values.
 */
export function parseSinceCutoff(since?: string): SinceCutoff | null {
  if (since === undefined) return null;
  const trimmed = since.trim();
  if (trimmed === "") return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    throw new RangeError(`Invalid since cutover timestamp: "${since}"`);
  }
  return Object.freeze({ iso: new Date(ms).toISOString(), ms });
}

export function extractRecordTimestampMs(
  record: Record<string, unknown>,
): number | null {
  if (typeof record.recordedAt === "string" && record.recordedAt !== "") {
    const ms = Date.parse(record.recordedAt);
    if (Number.isFinite(ms)) return ms;
  }
  const resourceSpans = Array.isArray(record.resourceSpans)
    ? record.resourceSpans
    : null;
  if (resourceSpans && resourceSpans.length > 0) {
    const scopeSpans = Array.isArray(
      (resourceSpans[0] as Record<string, unknown>)?.scopeSpans,
    )
      ? ((resourceSpans[0] as Record<string, unknown>).scopeSpans as unknown[])
      : [];
    const spans = Array.isArray(
      (scopeSpans[0] as Record<string, unknown>)?.spans,
    )
      ? ((scopeSpans[0] as Record<string, unknown>).spans as Record<
          string,
          unknown
        >[])
      : [];
    const endNano = spans[0]?.endTimeUnixNano ?? spans[0]?.startTimeUnixNano;
    if (typeof endNano === "string" && /^\d+$/u.test(endNano)) {
      const ms = Number(BigInt(endNano) / 1_000_000n);
      if (Number.isFinite(ms)) return ms;
    }
  }
  return null;
}

export function isRecordAtOrAfterCutoff(
  record: Record<string, unknown>,
  cutoffMs: number,
): boolean {
  const ts = extractRecordTimestampMs(record);
  return ts === null || ts >= cutoffMs;
}

export function isIsoAtOrAfterCutoff(raw: unknown, cutoffMs: number): boolean {
  if (typeof raw !== "string" || raw === "") return true;
  const ts = Date.parse(raw);
  return !Number.isFinite(ts) || ts >= cutoffMs;
}

export function filterRecordsSince(
  records: readonly Record<string, unknown>[],
  cutoffMs: number | null,
): readonly Record<string, unknown>[] {
  return cutoffMs === null
    ? records
    : records.filter((rec) => isRecordAtOrAfterCutoff(rec, cutoffMs));
}

export function filterMergedPrsSince(
  pulls: readonly Record<string, unknown>[],
  cutoffMs: number | null,
): readonly Record<string, unknown>[] {
  if (cutoffMs === null) return pulls;
  return pulls.filter(
    (pr) =>
      typeof pr?.merged_at === "string" &&
      pr.merged_at !== "" &&
      isIsoAtOrAfterCutoff(pr.merged_at, cutoffMs),
  );
}
