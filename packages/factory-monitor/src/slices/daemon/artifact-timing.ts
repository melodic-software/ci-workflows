/**
 * Workflow run timing extraction and 0ms OTel artifact duration backfill helpers.
 */

const NANOS_PER_MS = 1_000_000n;

export interface WorkflowRunTiming {
  readonly startMs: number;
  readonly endMs: number;
  readonly durationMs: number;
  readonly execStartMs?: number | null;
  readonly execDurationMs?: number | null;
  readonly url?: string;
}

export interface ExtractedRunTiming {
  readonly startMs: number | null;
  readonly endMs: number | null;
  readonly durationMs: number | null;
}

function asObj(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function parseIsoMs(raw: unknown): number | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Extract real workflow run timing, preferring `run_started_at -> updated_at`
 * and falling back to `created_at -> updated_at` when missing or zero-length.
 */
export function extractWorkflowRunTiming(
  run: Record<string, unknown>,
): ExtractedRunTiming {
  const endMs = parseIsoMs(run.updated_at);
  const startedMs = parseIsoMs(run.run_started_at);
  const createdMs = parseIsoMs(run.created_at);

  if (startedMs !== null && endMs !== null && endMs > startedMs) {
    return { startMs: startedMs, endMs, durationMs: endMs - startedMs };
  }
  if (createdMs !== null && endMs !== null && endMs > createdMs) {
    return { startMs: createdMs, endMs, durationMs: endMs - createdMs };
  }
  const fallbackStart = startedMs ?? createdMs;
  if (fallbackStart !== null && endMs !== null && endMs >= fallbackStart) {
    return {
      startMs: fallbackStart,
      endMs,
      durationMs: endMs - fallbackStart,
    };
  }
  return { startMs: fallbackStart, endMs, durationMs: null };
}

/**
 * Extract actual job execution duration (`run_started_at -> updated_at`) without
 * falling back to `created_at -> updated_at` (which conflates runner queue wait
 * with slow test execution). Returns `null` if either timestamp is missing or inverted.
 */
export function extractExecutionDurationMs(
  run: Record<string, unknown>,
): number | null {
  const startedMs = parseIsoMs(run.run_started_at);
  const endMs = parseIsoMs(run.updated_at);
  if (startedMs === null || endMs === null || endMs < startedMs) {
    return null;
  }
  return Math.max(0, endMs - startedMs);
}

/**
 * Extract runner queue wait duration (`created_at -> run_started_at`), clamped at `>= 0`.
 * Returns `null` if either timestamp is missing.
 */
export function extractQueueWaitMs(
  run: Record<string, unknown>,
): number | null {
  const createdMs = parseIsoMs(run.created_at);
  const startedMs = parseIsoMs(run.run_started_at);
  if (createdMs === null || startedMs === null) {
    return null;
  }
  return Math.max(0, startedMs - createdMs);
}

/**
 * Build a map of positive workflow run timings keyed by stringified `run.id`.
 */
export function collectPositiveRunTimings(
  runs: readonly Record<string, unknown>[],
): Map<string, WorkflowRunTiming> {
  const out = new Map<string, WorkflowRunTiming>();
  for (const run of runs) {
    if (!run || typeof run !== "object") continue;
    if (typeof run.id !== "number") continue;
    const status =
      typeof run.status === "string" ? run.status.toLowerCase() : "";
    if (status !== "completed") continue;
    const timing = extractWorkflowRunTiming(run);
    const execStartMs = parseIsoMs(run.run_started_at);
    const execDurationMs = extractExecutionDurationMs(run);
    const htmlUrl =
      typeof run.html_url === "string" && run.html_url.trim() !== ""
        ? run.html_url.trim()
        : undefined;
    if (
      timing.startMs !== null &&
      timing.endMs !== null &&
      timing.durationMs !== null &&
      timing.durationMs > 0
    ) {
      out.set(String(run.id), {
        startMs: timing.startMs,
        endMs: timing.endMs,
        durationMs: timing.durationMs,
        execStartMs,
        execDurationMs,
        ...(htmlUrl ? { url: htmlUrl } : {}),
      });
    }
  }
  return out;
}

function readSpanRunId(attrs: unknown): string | null {
  if (!Array.isArray(attrs)) return null;
  for (const entry of attrs) {
    const attr = asObj(entry);
    if (attr?.key !== "cicd.pipeline.run.id") continue;
    const val = asObj(attr.value);
    const raw = val?.stringValue ?? val?.intValue;
    if (raw !== undefined && String(raw).trim() !== "") {
      return String(raw).trim();
    }
  }
  return null;
}

function spanNeedsDurationBackfill(span: Record<string, unknown>): boolean {
  if (!span.startTimeUnixNano || !span.endTimeUnixNano) return true;
  try {
    const startNs = BigInt(String(span.startTimeUnixNano));
    const endNs = BigInt(String(span.endTimeUnixNano));
    return endNs <= startNs;
  } catch {
    return true;
  }
}

function enrichResourceSpansRecord(
  rec: Record<string, unknown>,
  runTimingById: ReadonlyMap<string, WorkflowRunTiming>,
): Record<string, unknown> {
  if (!Array.isArray(rec.resourceSpans)) return rec;
  let changed = false;

  const nextResourceSpans = rec.resourceSpans.map((rsEntry) => {
    const rs = asObj(rsEntry);
    if (!rs || !Array.isArray(rs.scopeSpans)) return rsEntry;
    let rsChanged = false;

    const nextScopeSpans = rs.scopeSpans.map((ssEntry) => {
      const ss = asObj(ssEntry);
      if (!ss || !Array.isArray(ss.spans)) return ssEntry;
      let ssChanged = false;

      const nextSpans = ss.spans.map((spEntry) => {
        const sp = asObj(spEntry);
        if (!sp || !spanNeedsDurationBackfill(sp)) return spEntry;
        const runId = readSpanRunId(sp.attributes);
        if (!runId) return spEntry;
        const timing = runTimingById.get(runId);
        if (!timing) return spEntry;
        const backfillStartMs =
          timing.execDurationMs !== undefined
            ? timing.execDurationMs !== null &&
              timing.execDurationMs > 0 &&
              timing.execStartMs != null
              ? timing.execStartMs
              : null
            : timing.startMs;
        if (backfillStartMs === null) return spEntry;
        ssChanged = true;
        return Object.freeze({
          ...sp,
          startTimeUnixNano: String(
            BigInt(Math.max(0, Math.round(backfillStartMs))) * NANOS_PER_MS,
          ),
          endTimeUnixNano: String(
            BigInt(Math.max(0, Math.round(timing.endMs))) * NANOS_PER_MS,
          ),
        });
      });

      if (!ssChanged) return ssEntry;
      rsChanged = true;
      return Object.freeze({ ...ss, spans: Object.freeze(nextSpans) });
    });

    if (!rsChanged) return rsEntry;
    changed = true;
    return Object.freeze({ ...rs, scopeSpans: Object.freeze(nextScopeSpans) });
  });

  return changed
    ? Object.freeze({
        ...rec,
        resourceSpans: Object.freeze(nextResourceSpans),
      })
    : rec;
}

/**
 * Backfill 0ms OTLP artifact spans and `lane-outcome` records using real GitHub Actions
 * workflow run durations matched by `runId`.
 */
export function enrichArtifactRecordsWithRunTiming(
  records: readonly Record<string, unknown>[],
  runTimingById: ReadonlyMap<string, WorkflowRunTiming>,
): Record<string, unknown>[] {
  if (runTimingById.size === 0) return [...records];
  return records.map((rec) => {
    if (!rec || typeof rec !== "object") return rec;
    if (Array.isArray(rec.resourceSpans)) {
      return enrichResourceSpansRecord(rec, runTimingById);
    }
    if (rec.kind === "lane-outcome" && rec.runId != null) {
      const timing = runTimingById.get(String(rec.runId).trim());
      if (timing) {
        const currentDur =
          typeof rec.durationMs === "number" ? rec.durationMs : 0;
        const backfillDur =
          timing.execDurationMs !== undefined
            ? timing.execDurationMs
            : timing.durationMs;
        const shouldBackfillDur =
          currentDur <= 0 && backfillDur !== null && backfillDur > 0;
        const shouldBackfillUrl =
          typeof rec.url !== "string" &&
          typeof timing.url === "string" &&
          timing.url !== "";
        if (shouldBackfillDur || shouldBackfillUrl) {
          return Object.freeze({
            ...rec,
            ...(shouldBackfillDur ? { durationMs: backfillDur } : {}),
            ...(shouldBackfillUrl ? { url: timing.url } : {}),
          });
        }
      }
    }
    return rec;
  });
}

/**
 * Collect `repo#prNumber` keys already covered by artifact or file `pr-ci-hold` events.
 */
export function collectCoveredCiHoldKeys(
  events: readonly Record<string, unknown>[],
): Set<string> {
  const covered = new Set<string>();
  for (const ev of events) {
    if (!ev || typeof ev !== "object" || ev.kind !== "pr-ci-hold") continue;
    const rawPr =
      ev.prNumber ??
      (ev.entityKind === "pr" ? ev.entityId : undefined) ??
      ev.pr;
    const prNum =
      typeof rawPr === "number"
        ? rawPr
        : typeof rawPr === "string" && /^\d+$/u.test(rawPr.trim())
          ? Number(rawPr.trim())
          : null;
    if (prNum === null || !Number.isFinite(prNum)) continue;
    const repoName =
      typeof ev.repository === "string" && ev.repository.trim() !== ""
        ? ev.repository.trim()
        : "*";
    covered.add(`${repoName}#${prNum}`);
  }
  return covered;
}
