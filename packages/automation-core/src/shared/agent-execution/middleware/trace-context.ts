/**
 * Step 1 middleware: derives W3C traceparent and records monotonic `process.hrtime.bigint()` latency.
 */

import { deriveTraceContext } from "#shared/telemetry/index.ts";

import type { ExecutionMiddleware } from "./types.ts";

export const withTraceContext: ExecutionMiddleware = async (ctx, next) => {
  ctx.traceContext = deriveTraceContext({
    traceparent: ctx.invocation.traceparent,
    runId: ctx.runId,
    runAttempt: ctx.runAttempt,
    stage: ctx.stage,
  });
  const startWallNs = BigInt(Date.now()) * 1_000_000n;
  const startMonoNs = process.hrtime.bigint();
  ctx.startTimeUnixNano = startWallNs;

  try {
    await next();
  } finally {
    const elapsedNs = process.hrtime.bigint() - startMonoNs;
    const boundedElapsedNs = elapsedNs > 0n ? elapsedNs : 1n;
    ctx.endTimeUnixNano = startWallNs + boundedElapsedNs;
    ctx.durationMs = Number(boundedElapsedNs / 1_000_000n);
  }
};
