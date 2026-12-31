import type { ExecutionMiddleware } from "./types.ts";

export const withWebAccessCheck: ExecutionMiddleware = async (ctx, next) => {
  await next();
  const report = ctx.driver?.inspectWebAccess?.(ctx.transportResponse?.stdout ?? "");
  let claim = "the agent's web requests were not checked";
  let problem = report?.uncheckedMode;
  if (ctx.invocation.toolProfile === "readonly-research") {
    claim = "research had no working web access";
    problem = report === undefined ? "its harness cannot show web access" : report.problem;
    if (problem === undefined) {
      process.stderr.write(`::notice title=Research web access::${report?.evidence}\n`);
    }
  }
  if (problem === undefined) return;
  ctx.webAccessProblem = `${claim}: ${problem}`;
  ctx.extraProblems.push(ctx.webAccessProblem);
  ctx.validatedStructuredOutput = undefined;
  process.stderr.write(`::error title=Agent web access::${ctx.webAccessProblem}\n`);
};
