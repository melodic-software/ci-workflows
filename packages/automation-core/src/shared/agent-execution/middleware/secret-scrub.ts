import { collectSecretValues } from "#shared/secrets/index.ts";

import { createLiveLogCollector, type LiveLogCollector } from "../live-log.ts";
import { scrubCredentials } from "../security.ts";
import { resolveMaxOutputBytes } from "../transport.ts";
import type { ExecutionContext, ExecutionMiddleware } from "./types.ts";

function collectAllSecrets(ctx: ExecutionContext): readonly string[] {
  const secretSet = new Set<string>(collectSecretValues(ctx.invocation.credential));
  if (ctx.mcpSecrets !== undefined) {
    for (const val of Object.values(ctx.mcpSecrets)) {
      if (val !== "") secretSet.add(val);
    }
  }
  return Object.freeze([...secretSet].sort((left, right) => right.length - left.length));
}

function attachLiveLogCollector(ctx: ExecutionContext): LiveLogCollector | undefined {
  const parseLine = ctx.driver?.parseLiveLogLine;
  if ((!ctx.liveLog && !ctx.writeLogFile) || parseLine === undefined) return undefined;
  const collector = createLiveLogCollector({
    secrets: ctx.secretsToScrub,
    parseLine,
    write: ctx.liveLog ? (ctx.liveLogWriter ?? ((text) => process.stdout.write(text))) : undefined,
  });
  const existingOnLine = ctx.transportRequest.onStdoutLine;
  let bytesLeft = resolveMaxOutputBytes(ctx.transportRequest.maxOutputBytes);
  let logFailed = false;
  ctx.transportRequest = Object.freeze({
    ...ctx.transportRequest,
    onStdoutLine: (line: string) => {
      existingOnLine?.(line);
      bytesLeft -= Buffer.byteLength(line);
      if (bytesLeft < 0 || logFailed) return;
      try {
        collector.onLine(line);
      } catch {
        logFailed = true;
      }
    },
  });
  return collector;
}

function finalizeScrubbedResponse(
  ctx: ExecutionContext,
  collector: LiveLogCollector | undefined,
): void {
  if (ctx.transportResponse !== undefined) {
    if (
      collector !== undefined &&
      !collector.hasSeenLines() &&
      ctx.transportResponse.stdout !== ""
    ) {
      for (const line of ctx.transportResponse.stdout.split(/\r?\n/u)) {
        collector.onLine(line);
      }
    }
    ctx.transportResponse = Object.freeze({
      ...ctx.transportResponse,
      stdout: scrubCredentials(ctx.transportResponse.stdout, ctx.secretsToScrub),
      stderr: scrubCredentials(ctx.transportResponse.stderr, ctx.secretsToScrub),
    });
  }
  if (collector !== undefined) {
    ctx.liveLogLines = collector.getLines();
  }
}

export const withSecretScrub: ExecutionMiddleware = async (ctx, next) => {
  ctx.secretsToScrub = collectAllSecrets(ctx);
  const collector = attachLiveLogCollector(ctx);
  collector?.start();
  try {
    await next();
  } finally {
    try {
      finalizeScrubbedResponse(ctx, collector);
    } finally {
      collector?.stop();
    }
  }
};
