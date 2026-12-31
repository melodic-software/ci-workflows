import { DEFAULT_OUTPUT_MAX_BYTES } from "../constants.ts";
import type { SubagentSupport } from "../harnesses/types.ts";
import type { ExecutionContext, ExecutionMiddleware } from "./types.ts";

function stopAboveLimit(
  ctx: ExecutionContext,
  support: SubagentSupport,
  limit: number,
): AbortSignal {
  const count = support.createCounter();
  const stop = new AbortController();
  const { onStdoutLine } = ctx.transportRequest;
  ctx.transportRequest = Object.freeze({
    ...ctx.transportRequest,
    signal: stop.signal,
    onStdoutLine: (line: string) => {
      onStdoutLine?.(line);
      if (count(line) > limit) stop.abort();
    },
  });
  return stop.signal;
}

function insertAfterFirstLine(stdout: string, lines: readonly string[]): string {
  const at = stdout.indexOf("\n") + 1;
  return `${stdout.slice(0, at)}${lines.map((line) => `${line}\n`).join("")}${stdout.slice(at)}`;
}

function saveTranscripts(ctx: ExecutionContext, support: SubagentSupport): void {
  if (ctx.transportResponse === undefined) return;
  const { lines, leftOut } = support.readTranscripts(
    ctx.prepared.isolatedHomeDir,
    DEFAULT_OUTPUT_MAX_BYTES,
  );
  if (leftOut > 0) {
    ctx.extraProblems.push(`the transcript lacks ${leftOut} workflow agents, over the size cap`);
  }
  ctx.transportResponse = Object.freeze({
    ...ctx.transportResponse,
    stdout: insertAfterFirstLine(ctx.transportResponse.stdout, lines),
  });
}

export const withSubagents: ExecutionMiddleware = async (ctx, next) => {
  const limit = ctx.invocation.maxSubagents;
  const support = ctx.driver?.subagents;
  if (limit === undefined || support === undefined) return next();
  const stopped = stopAboveLimit(ctx, support, limit);
  await next();
  saveTranscripts(ctx, support);
  if (!stopped.aborted) return;
  ctx.subagentLimitProblem = `the run was stopped because it asked for more than ${limit} subagents, the limit in execution.harnessSettings.${ctx.harness}.maxSubagents of automation.json`;
  ctx.extraProblems.push(ctx.subagentLimitProblem);
  process.stderr.write(`::error title=Subagent limit::${ctx.subagentLimitProblem}\n`);
};
