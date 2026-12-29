import type { ExecutionMiddleware } from "./types.ts";

/** Research that did not reach the web fails and leaves no report, however well it is written. */
export const withWebAccessCheck: ExecutionMiddleware = async (ctx, next) => {
  await next();
  if (ctx.invocation.toolProfile !== "readonly-research") return;

  const report = ctx.driver?.inspectWebAccess?.(ctx.transportResponse?.stdout ?? "");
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
