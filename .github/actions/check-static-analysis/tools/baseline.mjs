import { writeError } from "./step-log.mjs";

export function warn(ctx, message) {
  const log = ctx.log ?? writeError;
  log(`[warn] ${message}`);
}

export function assumeAlreadyPresent(findings, baseFindings, hasNoBaseline) {
  return [
    ...baseFindings.filter((item) => !hasNoBaseline(item)),
    ...findings.filter(hasNoBaseline),
  ];
}
