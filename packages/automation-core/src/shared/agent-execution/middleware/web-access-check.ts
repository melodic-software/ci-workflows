import type { ExecutionMiddleware } from "./types.ts";

export const withWebAccessCheck: ExecutionMiddleware = async (ctx, next) => {
  await next();
  const report = ctx.driver?.inspectWebAccess?.(ctx.transportResponse?.stdout ?? "", ctx.prepared);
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
