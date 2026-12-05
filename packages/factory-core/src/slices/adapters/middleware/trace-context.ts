/**
 * Trace context middleware (`withTraceContext`):
 * Derives a child W3C `TRACEPARENT` preserving incoming `traceId`/`parentSpanId`
 * and records high-resolution span timing.
 */

import { deriveTraceContext } from "../../../shared/otel-telemetry.ts";
import type { AgentMiddleware } from "../pipeline-types.ts";

export interface TraceContextMiddlewareOptions {
  readonly now?: () => number;
}

/**
 * Compose W3C `traceparent` propagation and span timing around an adapter invocation.
 * Always derives a fresh child `spanId` via `deriveTraceContext`, preserving incoming
 * `traceId` and `parentSpanId` when `request.traceparent` is valid.
 */
export function withTraceContext(
  options: TraceContextMiddlewareOptions = {},
): AgentMiddleware {
  const now = options.now ?? Date.now;

  return async function traceContextMiddleware(ctx, next) {
    const startTimeMs = now();
    const derived = deriveTraceContext({
      parentTraceparent: ctx.request.traceparent ?? "",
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
