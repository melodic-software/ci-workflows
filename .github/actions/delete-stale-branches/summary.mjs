const row = (cells) =>
  `| ${cells.map((c) => String(c ?? "").replaceAll("|", "\\|")).join(" | ")} |`;
const TABLE_HEAD = [
  row(["Branch", "SHA", "Rule", "Issue", "PR"]),
  row(["---", "---", "---", "---", "---"]),
];
const candidateRow = (c) =>
  row([
    `\`${c.name}\``,
    c.sha.slice(0, 12),
    c.rule,
    c.issue ? `#${c.issue}` : "",
    c.pr ? `#${c.pr}` : "",
  ]);
const reasons = (list) => list.map((r) => `- \`${r.name}\`: ${r.reason}`);
const dryRunNote = (dryRun) => (dryRun ? " (dry-run: nothing deleted)" : "");

export function describePlan({ dryRun, cap, results, planned, unevaluated, listed }) {
  const withVerdict = (verdict) => results.filter((r) => r.verdict === verdict);
  const reported = withVerdict("report");
  const kept = withVerdict("keep");
  const unevaluatedNote = [
    "",
    `${unevaluated} branch(es) not evaluated this run (cap ${cap} reached or call budget spent); the next run starts at a different point in the listing.`,
  ];
  return [
    `### Branch cleanup plan${dryRunNote(dryRun)}`,
    "",
    `${listed} branches: ${withVerdict("delete").length} deletable, ${kept.length} kept, ${reported.length} for a person, ${withVerdict("excluded").length} excluded. Cap ${cap}.`,
    "",
    `#### ${dryRun ? "Would delete" : "Listed for the delete job"} (${planned.length})`,
    "",
    ...TABLE_HEAD,
    ...planned.map(candidateRow),
    ...(unevaluated > 0 ? unevaluatedNote : []),
    "",
    `#### For a person (${reported.length})`,
    "",
    ...reasons(reported),
    "",
    `#### Kept (${kept.length})`,
    "",
    ...reasons(kept),
  ].join("\n");
}

export function describeRemoval({ dryRun, planned, deleted, skipped }) {
  const shown = dryRun ? planned : planned.filter((c) => deleted.some((d) => d.branch === c.name));
  return [
    `### Branch cleanup${dryRunNote(dryRun)}`,
    "",
    dryRun ? `#### Would delete (${planned.length})` : `#### Deleted (${deleted.length})`,
    "",
    ...TABLE_HEAD,
    ...shown.map(candidateRow),
    ...(skipped.length > 0 ? ["", "#### Skipped at delete time", "", ...reasons(skipped)] : []),
  ].join("\n");
}
