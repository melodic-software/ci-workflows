export function warn(ctx, message) {
  const log = ctx.log ?? ((line) => process.stderr.write(`${line}\n`));
  log(`[warn] ${message}`);
}

export function assumeAlreadyPresent(findings, baseFindings, hasNoBaseline) {
  return [
    ...baseFindings.filter((item) => !hasNoBaseline(item)),
    ...findings.filter(hasNoBaseline),
  ];
}
