import { MAX_SUBAGENTS_SETTING } from "#shared/kernel/index.ts";

import { DEFAULT_OUTPUT_MAX_BYTES, MAX_STDOUT_LINE_BYTES } from "../constants.ts";
import type { SubagentSupport } from "../harnesses/types.ts";
import type { ExecutionContext, ExecutionMiddleware } from "./types.ts";

interface StopReasons {
  leftSandbox: boolean;
  limitProblem?: string | undefined;
}

function limitProblemIn(ctx: ExecutionContext, line: string, started: number): string | undefined {
  const limit = ctx.invocation.maxSubagents;
  if (limit === undefined) return undefined;
  const setting = `the limit in ${MAX_SUBAGENTS_SETTING} of automation.json`;
  if (started > limit) {
    return `the run was stopped because it asked for more than ${limit} subagents, ${setting}`;
  }
  return Buffer.byteLength(line) >= MAX_STDOUT_LINE_BYTES
    ? `the run was stopped because a line of its output was too long to count its subagents against ${setting}`
    : undefined;
}

function watchSubagents(ctx: ExecutionContext, support: SubagentSupport): StopReasons {
  const watch = support.createWatch();
  const stop = new AbortController();
  const reasons: StopReasons = { leftSandbox: false };
  let { onStdoutLine } = ctx.transportRequest;
  ctx.transportRequest = Object.freeze({
    ...ctx.transportRequest,
    signal: stop.signal,
    onStdoutLine: (line: string) => {
      const { started, leftSandbox } = watch(line);
      reasons.leftSandbox = leftSandbox;
      reasons.limitProblem ??= limitProblemIn(ctx, line, started);
      if (leftSandbox || reasons.limitProblem !== undefined) stop.abort();
      try {
        onStdoutLine?.(line);
      } catch {
        onStdoutLine = undefined;
      }
    },
  });
  return reasons;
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

const reportStop = (title: string, problem: string) =>
  process.stderr.write(`::error title=${title}::${problem}\n`);

export const withSubagents: ExecutionMiddleware = async (ctx, next) => {
  const support = ctx.driver?.subagents;
  if (support === undefined) return next();
  const reasons = watchSubagents(ctx, support);
  await next();
  if (reasons.leftSandbox) {
    const violation =
      "the run was stopped because it sent work to a cloud session, outside its sandbox; that session may still run";
    ctx.policyViolations.push(violation);
    reportStop("Subagent outside the sandbox", violation);
  }
  if (reasons.limitProblem !== undefined) {
    ctx.subagentLimitProblem = reasons.limitProblem;
    ctx.extraProblems.push(reasons.limitProblem);
    reportStop("Subagent limit", reasons.limitProblem);
  }
  if (ctx.invocation.maxSubagents === undefined) return;
  try {
    saveTranscripts(ctx, support);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
    ctx.extraProblems.push(`the transcript lacks the workflow agents: ${code}`);
  }
};
