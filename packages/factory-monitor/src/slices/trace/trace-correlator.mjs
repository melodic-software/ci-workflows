/**
 * Pure correlated OTel trace tree reconstructor across `Issue -> Lane -> Run -> Agent -> PR -> Merge`.
 * Zero I/O.
 */

import {
  escapeTableCell,
  formatSchemaJson,
} from "../../shared/ndjson-format.mjs";

/** @typedef {import("../../shared/types.js").CorrelatedTraceTimeline} CorrelatedTraceTimeline */
/** @typedef {import("../../shared/types.js").TraceQueryReport} TraceQueryReport */
/** @typedef {import("../../shared/types.js").TraceSpanNode} TraceSpanNode */

/**
 * Extract string/int attribute value from an OTLP attribute array.
 * @param {unknown} attrs
 * @returns {Record<string, string>}
 */
function readOtlpAttributes(attrs) {
  /** @type {Record<string, string>} */
  const out = {};
  if (!Array.isArray(attrs)) return out;
  for (const entry of attrs) {
    if (!entry || typeof entry !== "object") continue;
    const key = typeof entry.key === "string" ? entry.key : "";
    const val = /** @type {Record<string, unknown> | undefined} */ (
      entry.value
    );
    if (!key || !val || typeof val !== "object") continue;
    if (typeof val.stringValue === "string") out[key] = val.stringValue;
    else if (val.intValue !== undefined) out[key] = String(val.intValue);
    else if (val.doubleValue !== undefined) out[key] = String(val.doubleValue);
    else if (val.boolValue !== undefined) out[key] = String(val.boolValue);
  }
  return out;
}

/**
 * Extract normalized `TraceSpanNode` records from OTLP `resourceSpans` or `lane-outcome` JSONL records.
 * @param {readonly Record<string, unknown>[]} records
 * @returns {Map<string, TraceSpanNode[]>}
 */
function collectSpansByTrace(records) {
  /** @type {Map<string, TraceSpanNode[]>} */
  const byTrace = new Map();

  const pushSpan = (
    /** @type {string} */ traceId,
    /** @type {TraceSpanNode} */ node,
  ) => {
    const existing = byTrace.get(traceId) ?? [];
    existing.push(node);
    byTrace.set(traceId, existing);
  };

  for (const rec of records) {
    if (!rec || typeof rec !== "object") continue;
    if (Array.isArray(rec.resourceSpans)) {
      for (const rs of rec.resourceSpans) {
        const scopes = Array.isArray(rs?.scopeSpans) ? rs.scopeSpans : [];
        for (const ss of scopes) {
          const spans = Array.isArray(ss?.spans) ? ss.spans : [];
          for (const sp of spans) {
            if (
              typeof sp?.traceId !== "string" ||
              typeof sp?.spanId !== "string"
            ) {
              continue;
            }
            const attrs = readOtlpAttributes(sp.attributes);
            const startMs = sp.startTimeUnixNano
              ? Number(BigInt(String(sp.startTimeUnixNano)) / 1_000_000n)
              : null;
            const endMs = sp.endTimeUnixNano
              ? Number(BigInt(String(sp.endTimeUnixNano)) / 1_000_000n)
              : null;
            const durationMs =
              startMs !== null && endMs !== null && endMs >= startMs
                ? endMs - startMs
                : null;
            pushSpan(
              sp.traceId,
              Object.freeze({
                spanId: sp.spanId,
                parentSpanId:
                  typeof sp.parentSpanId === "string" && sp.parentSpanId !== ""
                    ? sp.parentSpanId
                    : null,
                name: typeof sp.name === "string" ? sp.name : "span",
                stage: attrs["cicd.pipeline.stage"] ?? "",
                lane: attrs["cicd.pipeline.task.name"] ?? "",
                status:
                  attrs["cicd.pipeline.task.run.result"] ??
                  (sp.status?.code === 2 ? "failure" : "success"),
                durationMs,
                recordedAt:
                  endMs !== null && Number.isFinite(endMs)
                    ? new Date(endMs).toISOString()
                    : "",
                ...(attrs["factory.entity.kind"]
                  ? { entityKind: attrs["factory.entity.kind"] }
                  : {}),
                ...(attrs["factory.entity.id"]
                  ? { entityId: attrs["factory.entity.id"] }
                  : {}),
              }),
            );
          }
        }
      }
      continue;
    }

    if (
      rec.kind === "lane-outcome" &&
      typeof rec.traceId === "string" &&
      typeof rec.spanId === "string"
    ) {
      pushSpan(
        rec.traceId,
        Object.freeze({
          spanId: rec.spanId,
          parentSpanId:
            typeof rec.parentSpanId === "string" && rec.parentSpanId !== ""
              ? rec.parentSpanId
              : null,
          name: `lane-outcome.${String(rec.lane ?? "unknown")}`,
          stage: typeof rec.stage === "string" ? rec.stage : "",
          lane: typeof rec.lane === "string" ? rec.lane : "",
          status: typeof rec.outcome === "string" ? rec.outcome : "unknown",
          durationMs:
            typeof rec.durationMs === "number" ? rec.durationMs : null,
          recordedAt: typeof rec.recordedAt === "string" ? rec.recordedAt : "",
          ...(typeof rec.entityKind === "string"
            ? { entityKind: rec.entityKind }
            : {}),
          ...(typeof rec.entityId === "string"
            ? { entityId: rec.entityId }
            : {}),
        }),
      );
    }
  }
  return byTrace;
}

/**
 * Reconstruct correlated trace timelines, optionally filtered by `traceId`, `entityKind`, or `entityId`.
 * @param {readonly Record<string, unknown>[]} records
 * @param {{
 *   readonly traceId?: string;
 *   readonly entityKind?: string;
 *   readonly entityId?: string | number;
 *   readonly observedAt?: string;
 * }} [options]
 * @returns {TraceQueryReport}
 */
export function queryTraces(records, options = {}) {
  const observedAt = options.observedAt ?? new Date().toISOString();
  const byTrace = collectSpansByTrace(records);
  /** @type {CorrelatedTraceTimeline[]} */
  const traces = [];

  for (const [traceId, rawSpans] of [...byTrace.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    if (options.traceId && traceId !== options.traceId) continue;

    const spans = [...rawSpans].sort(
      (a, b) =>
        (a.parentSpanId === null ? 0 : 1) - (b.parentSpanId === null ? 0 : 1) ||
        a.recordedAt.localeCompare(b.recordedAt) ||
        a.spanId.localeCompare(b.spanId),
    );
    const firstWithEntity = spans.find(
      (s) => s.entityKind !== undefined && s.entityId !== undefined,
    );
    const entityKind = firstWithEntity?.entityKind ?? null;
    const entityId = firstWithEntity?.entityId ?? null;

    if (
      options.entityKind &&
      !spans.some((s) => s.entityKind === options.entityKind)
    ) {
      continue;
    }
    if (
      options.entityId !== undefined &&
      String(options.entityId) !== "" &&
      !spans.some((s) => s.entityId === String(options.entityId))
    ) {
      continue;
    }

    traces.push(
      Object.freeze({
        traceId,
        entityKind,
        entityId,
        spanCount: spans.length,
        spans: Object.freeze(spans),
      }),
    );
  }

  return Object.freeze({
    schemaVersion: 1,
    observedAt,
    traces: Object.freeze(traces),
  });
}

/**
 * Render `TraceQueryReport` as schema-versioned JSON/NDJSON or `--pretty` Markdown.
 * @param {TraceQueryReport} report
 * @param {{ readonly pretty?: boolean; readonly ndjson?: boolean }} [options]
 * @returns {string}
 */
export function renderTraceOutput(report, options = {}) {
  if (!options.pretty) {
    return formatSchemaJson(
      { kind: "trace", ...report },
      { ndjson: Boolean(options.ndjson) },
    );
  }
  const lines = [
    "### Correlated OTel Traces",
    "",
    `Observed: \`${report.observedAt}\` | Traces: \`${report.traces.length}\``,
    "",
    "| Trace ID | Entity | Stage | Name | Span | Parent | Status | Duration |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const tr of report.traces) {
    const entity =
      tr.entityKind && tr.entityId ? `${tr.entityKind}#${tr.entityId}` : "n/a";
    for (const sp of tr.spans) {
      const dur = sp.durationMs === null ? "n/a" : `${sp.durationMs} ms`;
      lines.push(
        `| \`${tr.traceId.slice(0, 12)}\` | ${escapeTableCell(entity)} | \`${escapeTableCell(sp.stage || "-")}\` | \`${escapeTableCell(sp.name)}\` | \`${sp.spanId}\` | \`${sp.parentSpanId ?? "root"}\` | \`${escapeTableCell(sp.status)}\` | ${dur} |`,
      );
    }
  }
  if (report.traces.length === 0) {
    lines.push("| _none_ | n/a | - | - | - | - | - | - |");
  }
  return `${lines.join("\n")}\n`;
}
