/**
 * Pure correlated OTel trace tree reconstructor across `Issue -> Lane -> Run -> Agent -> PR -> Merge`.
 * Zero I/O.
 */

import {
  escapeTableCell,
  formatSchemaJson,
} from "../../shared/ndjson-format.ts";
import type {
  CorrelatedTraceTimeline,
  TraceQueryReport,
  TraceSpanNode,
} from "../../shared/types.ts";

const NANOS_PER_MS = 1_000_000n;
const OTLP_ERROR_STATUS_CODE = 2;

export interface QueryTracesOptions {
  readonly traceId?: string;
  readonly entityKind?: string;
  readonly entityId?: string | number;
  readonly observedAt?: string;
}

export interface RenderTraceOptions {
  readonly pretty?: boolean;
  readonly ndjson?: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Extract string/int attribute value from an OTLP attribute array.
 */
function readOtlpAttributes(attrs: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!Array.isArray(attrs)) return out;
  for (const entry of attrs) {
    const rec = asRecord(entry);
    if (!rec) continue;
    const key = typeof rec.key === "string" ? rec.key : "";
    const val = asRecord(rec.value);
    if (!key || !val) continue;
    if (typeof val.stringValue === "string") out[key] = val.stringValue;
    else if (val.intValue !== undefined) out[key] = String(val.intValue);
    else if (val.doubleValue !== undefined) out[key] = String(val.doubleValue);
    else if (val.boolValue !== undefined) out[key] = String(val.boolValue);
  }
  return out;
}

/**
 * Extract normalized `TraceSpanNode` records from OTLP `resourceSpans` or `lane-outcome` JSONL records.
 */
function collectSpansByTrace(
  records: readonly Record<string, unknown>[],
): Map<string, TraceSpanNode[]> {
  const byTrace = new Map<string, TraceSpanNode[]>();

  const pushSpan = (traceId: string, node: TraceSpanNode): void => {
    const existing = byTrace.get(traceId) ?? [];
    existing.push(node);
    byTrace.set(traceId, existing);
  };

  for (const rec of records) {
    if (!rec || typeof rec !== "object") continue;
    if (Array.isArray(rec.resourceSpans)) {
      for (const rsEntry of rec.resourceSpans) {
        const rs = asRecord(rsEntry);
        const scopes = Array.isArray(rs?.scopeSpans) ? rs.scopeSpans : [];
        for (const ssEntry of scopes) {
          const ss = asRecord(ssEntry);
          const spans = Array.isArray(ss?.spans) ? ss.spans : [];
          for (const spEntry of spans) {
            const sp = asRecord(spEntry);
            if (
              !sp ||
              typeof sp.traceId !== "string" ||
              typeof sp.spanId !== "string"
            ) {
              continue;
            }
            const attrs = readOtlpAttributes(sp.attributes);
            const startMs = sp.startTimeUnixNano
              ? Number(BigInt(String(sp.startTimeUnixNano)) / NANOS_PER_MS)
              : null;
            const endMs = sp.endTimeUnixNano
              ? Number(BigInt(String(sp.endTimeUnixNano)) / NANOS_PER_MS)
              : null;
            const durationMs =
              startMs !== null && endMs !== null && endMs >= startMs
                ? endMs - startMs
                : null;
            const spStatus = asRecord(sp.status);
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
                  (spStatus?.code === OTLP_ERROR_STATUS_CODE
                    ? "failure"
                    : "success"),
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
 */
export function queryTraces(
  records: readonly Record<string, unknown>[],
  options: QueryTracesOptions = {},
): TraceQueryReport {
  const observedAt = options.observedAt ?? new Date().toISOString();
  const byTrace = collectSpansByTrace(records);
  const traces: CorrelatedTraceTimeline[] = [];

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
    schemaVersion: 1 as const,
    observedAt,
    traces: Object.freeze(traces),
  });
}

/**
 * Render `TraceQueryReport` as schema-versioned JSON/NDJSON or `--pretty` Markdown.
 */
export function renderTraceOutput(
  report: TraceQueryReport,
  options: RenderTraceOptions = {},
): string {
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
