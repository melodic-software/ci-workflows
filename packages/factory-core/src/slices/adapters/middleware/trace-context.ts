/**
 * Trace context middleware (`withTraceContext`):
 * Propagates or derives a W3C `TRACEPARENT` header and records high-resolution span timing.
 */

import {
  deriveTraceContext,
  parseTraceparent,
} from "../../observability/index.mjs";
import type { AgentMiddleware } from "../pipeline-types.ts";

export interface TraceContextMiddlewareOptions {
  readonly now?: () => number;
}

/**
 * Compose W3C `traceparent` propagation and span timing around an adapter invocation.
 * Preserves an already-valid `request.traceparent` verbatim (deriving a fresh W3C header
 * only when the caller passed an empty or malformed value) and populates `ctx.trace`.
 */
export function withTraceContext(
  options: TraceContextMiddlewareOptions = {},
): AgentMiddleware {
  const now = options.now ?? Date.now;

  return async function traceContextMiddleware(ctx, next) {
    const startTimeMs = now();
    const rawTraceparent = ctx.request.traceparent ?? "";
    const parsed = parseTraceparent(rawTraceparent);

    if (parsed !== null) {
      ctx.trace = {
        traceparent: rawTraceparent.trim(),
        traceId: parsed.traceId,
        spanId: parsed.parentSpanId,
        parentSpanId: null,
        startTimeMs,
      };
    } else {
      const derived = deriveTraceContext({
        lane: ctx.providerId,
        stage: "agent-adapter",
        credentialSecretName: ctx.request.credential.secretName,
      });
      ctx.trace = {
        traceparent: derived.traceparent,
        traceId: derived.traceId,
        spanId: derived.spanId,
        parentSpanId: derived.parentSpanId,
        startTimeMs,
      };
    }

    ctx.envOverrides.TRACEPARENT = ctx.trace.traceparent;

    try {
      return await next(ctx);
    } finally {
      const endTimeMs = now();
      ctx.trace.endTimeMs = endTimeMs;
      ctx.trace.durationMs = Math.max(0, endTimeMs - startTimeMs);
    }
  };
}
