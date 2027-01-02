import { DEFAULT_OUTPUT_MAX_BYTES } from "../constants.ts";
import type { SubagentSupport } from "../harnesses/types.ts";
import type { ExecutionContext, ExecutionMiddleware } from "./types.ts";

function watchSubagents(ctx: ExecutionContext, support: SubagentSupport): AbortSignal {
  const stop = new AbortController();
  let { onStdoutLine } = ctx.transportRequest;
  ctx.transportRequest = Object.freeze({
    ...ctx.transportRequest,
    signal: stop.signal,
    onStdoutLine: (line: string) => {
      if (support.leavesSandbox(line)) stop.abort();
      try {
        onStdoutLine?.(line);
      } catch {
        onStdoutLine = undefined;
      }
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
  const support = ctx.driver?.subagents;
  if (support === undefined) return next();
  const leftSandbox = watchSubagents(ctx, support);
  await next();
  if (leftSandbox.aborted) {
    const violation =
      "the run was stopped because it sent work to a cloud session, outside its sandbox; that session may still run";
    ctx.policyViolations.push(violation);
    process.stderr.write(`::error title=Subagent outside the sandbox::${violation}\n`);
  }
  if (ctx.invocation.harnessSettings === undefined) return;
  try {
    saveTranscripts(ctx, support);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
    ctx.extraProblems.push(`the transcript lacks the workflow agents: ${code}`);
  }
};
