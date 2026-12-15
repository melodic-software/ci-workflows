/**
 * Pure correlated OTel trace tree reconstructor across `Issue -> Lane -> Run -> Agent -> PR -> Merge`.
 * Zero I/O.
 */

import {
  escapeTableCell,
  formatSchemaJson,
} from "../../shared/ndjson-format.ts";
import { normalizeConsoleTelemetryRecord } from "../../shared/telemetry-normalizer.ts";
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

type SpanSourceKind = "otlp" | "lane-outcome";

interface DedupedSpanEntry {
  readonly source: SpanSourceKind;
  readonly node: TraceSpanNode;
}

function isPositiveDuration(value: number | null): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function mergeSpanNodes(
  existing: DedupedSpanEntry,
  incomingSource: SpanSourceKind,
  incoming: TraceSpanNode,
): DedupedSpanEntry {
  const preferIncoming =
    existing.source === "lane-outcome" && incomingSource === "otlp";
  const primary = preferIncoming ? incoming : existing.node;
  const secondary = preferIncoming ? existing.node : incoming;

  const durationMs = isPositiveDuration(primary.durationMs)
    ? primary.durationMs
    : isPositiveDuration(secondary.durationMs)
      ? secondary.durationMs
      : (primary.durationMs ?? secondary.durationMs);
  const status =
    primary.status && primary.status !== "unknown"
      ? primary.status
      : secondary.status;
  const entityKind = primary.entityKind ?? secondary.entityKind;
  const entityId = primary.entityId ?? secondary.entityId;

  return {
    source:
      existing.source === "otlp" || incomingSource === "otlp"
        ? "otlp"
        : "lane-outcome",
    node: Object.freeze({
      spanId: primary.spanId,
      parentSpanId: primary.parentSpanId ?? secondary.parentSpanId,
      name: primary.name,
      stage: primary.stage || secondary.stage,
      lane: primary.lane || secondary.lane,
      status,
      durationMs,
      recordedAt: primary.recordedAt || secondary.recordedAt,
      ...(entityKind ? { entityKind } : {}),
      ...(entityId ? { entityId } : {}),
    }),
  };
}

/**
 * Extract normalized `TraceSpanNode` records from OTLP `resourceSpans` or `lane-outcome` JSONL records,
 * deduplicating paired records that share `(traceId, spanId)`.
 */
function collectSpansByTrace(
  records: readonly object[],
): Map<string, TraceSpanNode[]> {
  const byTrace = new Map<string, Map<string, DedupedSpanEntry>>();

  const pushSpan = (
    traceId: string,
    source: SpanSourceKind,
    node: TraceSpanNode,
  ): void => {
    let traceSpans = byTrace.get(traceId);
    if (!traceSpans) {
      traceSpans = new Map<string, DedupedSpanEntry>();
      byTrace.set(traceId, traceSpans);
    }
    const existing = traceSpans.get(node.spanId);
    if (existing) {
      traceSpans.set(node.spanId, mergeSpanNodes(existing, source, node));
    } else {
      traceSpans.set(node.spanId, { source, node });
    }
  };

  for (const rawRec of records) {
    const rec = asRecord(rawRec);
    if (!rec) continue;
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
              "otlp",
              Object.freeze({
                spanId: sp.spanId,
                parentSpanId:
                  typeof sp.parentSpanId === "string" && sp.parentSpanId !== ""
                    ? sp.parentSpanId
                    : null,
                name: typeof sp.name === "string" ? sp.name : "span",
                stage:
                  attrs["automation.stage"] ??
                  attrs["cicd.pipeline.stage"] ??
                  "",
                lane:
                  attrs["automation.capability"] ??
                  attrs["cicd.pipeline.task.name"] ??
                  "",
                status:
                  attrs["automation.status"] ??
                  attrs["cicd.pipeline.task.run.result"] ??
                  (spStatus?.code === OTLP_ERROR_STATUS_CODE
                    ? "failure"
                    : "success"),
                durationMs,
                recordedAt:
                  endMs !== null && Number.isFinite(endMs)
                    ? new Date(endMs).toISOString()
                    : "",
                ...(attrs["automation.entity.kind"]
                  ? { entityKind: attrs["automation.entity.kind"] }
                  : {}),
                ...(attrs["automation.entity.id"]
                  ? { entityId: attrs["automation.entity.id"] }
                  : {}),
              }),
            );
          }
        }
      }
      continue;
    }

    const normalized = normalizeConsoleTelemetryRecord(rec);
    if (
      normalized.kind === "lane-outcome" &&
      typeof normalized.traceId === "string" &&
      typeof normalized.spanId === "string"
    ) {
      pushSpan(
        normalized.traceId,
        "lane-outcome",
        Object.freeze({
          spanId: normalized.spanId,
          parentSpanId:
            typeof normalized.parentSpanId === "string" &&
            normalized.parentSpanId !== ""
              ? normalized.parentSpanId
              : null,
          name: `lane-outcome.${String(normalized.lane ?? "unknown")}`,
          stage: typeof normalized.stage === "string" ? normalized.stage : "",
          lane: typeof normalized.lane === "string" ? normalized.lane : "",
          status:
            typeof normalized.outcome === "string"
              ? normalized.outcome
              : "unknown",
          durationMs:
            typeof normalized.durationMs === "number"
              ? normalized.durationMs
              : null,
          recordedAt:
            typeof normalized.recordedAt === "string"
              ? normalized.recordedAt
              : "",
          ...(typeof normalized.entityKind === "string"
            ? { entityKind: normalized.entityKind }
            : {}),
          ...(typeof normalized.entityId === "string"
            ? { entityId: normalized.entityId }
            : {}),
        }),
      );
    }
  }

  const out = new Map<string, TraceSpanNode[]>();
  for (const [traceId, spanMap] of byTrace.entries()) {
    out.set(
      traceId,
      [...spanMap.values()].map((entry) => entry.node),
    );
  }
  return out;
}

/**
 * Reconstruct correlated trace timelines, optionally filtered by `traceId`, `entityKind`, or `entityId`.
 */
export function queryTraces(
  records: readonly object[],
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
