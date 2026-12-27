import type { TraceContext } from "#shared/kernel/index.ts";

import { sha256Hex } from "./sha256-pure.ts";

const TRACEPARENT_PATTERN = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/u;
const FALLBACK_SPAN_ID = "0000000000000001";
const FALLBACK_TRACE_ID = "00000000000000000000000000000001";

export function parseTraceparent(raw: unknown): TraceContext | null {
  if (typeof raw !== "string") {
    return null;
  }
  const normalized = raw.trim().toLowerCase();
  const match = TRACEPARENT_PATTERN.exec(normalized);
  if (match === null) {
    return null;
  }
  const version = match[1] ?? "";
  const traceId = match[2] ?? "";
  const spanId = match[3] ?? "";
  const traceFlags = match[4] ?? "";
  if (version === "ff" || /^0{32}$/u.test(traceId) || /^0{16}$/u.test(spanId)) {
    return null;
  }
  return Object.freeze({
    traceId,
    spanId,
    traceFlags,
    traceparent: `${version}-${traceId}-${spanId}-${traceFlags}`,
  });
}

export function isValidTraceparent(raw: unknown): raw is string {
  return parseTraceparent(raw) !== null;
}

function buildDerivedContext(traceId: string, rawSpanId: string, traceFlags: string): TraceContext {
  const spanId = /^0{16}$/u.test(rawSpanId) ? FALLBACK_SPAN_ID : rawSpanId;
  return Object.freeze({
    traceId,
    spanId,
    traceFlags,
    traceparent: `00-${traceId}-${spanId}-${traceFlags}`,
  });
}

export function deriveTraceContext(seed?: {
  readonly traceparent?: string | undefined;
  readonly runId?: string | undefined;
  readonly runAttempt?: number | undefined;
  readonly stage?: string | undefined;
  readonly legId?: string | undefined;
  readonly partitionId?: string | undefined;
  readonly deriveChildSpan?: boolean | undefined;
}): TraceContext {
  const existing = parseTraceparent(seed?.traceparent);
  const runId = seed?.runId?.trim() || "automation-run";
  const attempt = String(seed?.runAttempt ?? 1);
  const stage = seed?.stage?.trim() || "execution";
  const legKey = seed?.legId?.trim() || seed?.partitionId?.trim() || "";
  if (existing !== null) {
    if (!seed?.deriveChildSpan && legKey === "") {
      return existing;
    }
    const childDigest = sha256Hex(
      `${existing.traceId}:${existing.spanId}:${runId}:${attempt}:${stage}:${legKey}`,
    );
    return buildDerivedContext(existing.traceId, childDigest.slice(0, 16), existing.traceFlags);
  }
  const digest = sha256Hex(
    legKey === "" ? `${runId}:${attempt}:${stage}` : `${runId}:${attempt}:${stage}:${legKey}`,
  );
  const rawTraceId = digest.slice(0, 32);
  const traceId = /^0{32}$/u.test(rawTraceId) ? FALLBACK_TRACE_ID : rawTraceId;
  return buildDerivedContext(traceId, digest.slice(32, 48), "01");
}

export function buildTraceContext(params: {
  readonly runId: string;
  readonly runAttempt?: number | undefined;
  readonly stage?: string | undefined;
}): TraceContext {
  return deriveTraceContext(params);
}
