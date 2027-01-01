import type { WebAccessWatch } from "../harnesses/types.ts";
import type { ExecutionContext, ExecutionMiddleware } from "./types.ts";

function watchWebAccess(ctx: ExecutionContext): WebAccessWatch | undefined {
  const watch = ctx.driver?.createWebAccessWatch?.(ctx.prepared);
  if (watch === undefined) return undefined;
  const { onStdoutLine } = ctx.transportRequest;
  ctx.transportRequest = Object.freeze({
    ...ctx.transportRequest,
    onStdoutLine: (line: string) => {
      watch.readLine(line);
      onStdoutLine?.(line);
    },
  });
  return watch;
}

export const withWebAccessCheck: ExecutionMiddleware = async (ctx, next) => {
  const watch = watchWebAccess(ctx);
  await next();
  const report = watch?.report(ctx.transportResponse?.stdout ?? "");
  if (report?.uncheckedMode !== undefined) {
    const violation = `the agent's network requests were not checked: ${report.uncheckedMode}`;
    ctx.policyViolations.push(violation);
    ctx.validatedStructuredOutput = undefined;
    process.stderr.write(`::error title=Agent web access::${violation}\n`);
    return;
  }
  if (ctx.invocation.toolProfile !== "readonly-research") return;

  const problem = report === undefined ? "its harness cannot show web access" : report.problem;
  if (problem === undefined) {
    process.stderr.write(`::notice title=Research web access::${report?.evidence}\n`);
    return;
  }
  ctx.webAccessProblem = `research had no working web access: ${problem}`;
  ctx.extraProblems.push(ctx.webAccessProblem);
  ctx.validatedStructuredOutput = undefined;
  process.stderr.write(`::error title=Research web access::${ctx.webAccessProblem}\n`);
};
