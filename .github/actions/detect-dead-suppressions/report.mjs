const MAX_LISTED = 100;

export const lineFor = ({ tool, path, line, rule, entry }) =>
  `\`${path}:${line}\`: ${tool} \`${rule}\`${entry ? ` for \`${entry}\`` : ""}`;

export const exclusionFor = ({ glob, rule }) =>
  `\`dead-suppressions-exclude\` entry \`${glob}\`${rule ? ` for \`${rule}\`` : ""}`;

function describeDead(dead) {
  const listed = dead.slice(0, MAX_LISTED).map((suppression) => `- ${lineFor(suppression)}`);
  const unlisted = dead.length - listed.length;
  if (unlisted > 0) listed.push(`- ${unlisted} more, listed in the log of the run below`);
  return {
    summary: [
      `These suppressions hide no finding (${dead.length}). The tool reports the same with and without them, and each one could hide a real finding later.`,
      "",
      ...listed,
    ],
    fix: [
      "Remove each listed rule from its suppression. If no rule is left, remove the empty `disable=` or `ignore[]` and its reason, but keep other settings in the same comment, such as `shell=` or `source=`. For a zizmor configuration file, remove the listed line. You can remove all of them together: that adds no finding.",
      "",
      "Not a fix: a new reason, a move to another line, a wider suppression, or a `dead-suppressions-exclude` entry. An entry is only for files that are copied into another repository where the suppression does hide a finding.",
    ],
  };
}

function describeIdle(exclusions) {
  return {
    summary: [
      `These entries leave out nothing (${exclusions.length}): the report is the same without them. They are in the workflow that calls \`maintenance-file-recurring-issues.yml\`, and they keep this issue open.`,
      "",
      ...exclusions.map((entry) => `- ${exclusionFor(entry)}`),
    ],
    fix: [
      "Remove each listed entry. If its files moved, correct its `glob` instead.",
      "",
      "Not a fix: a wider `glob`.",
    ],
  };
}

export function issueBody(dead, idleExclusions = []) {
  const parts = [
    ...(dead.length > 0 ? [describeDead(dead)] : []),
    ...(idleExclusions.length > 0 ? [describeIdle(idleExclusions)] : []),
  ];
  const joined = (key) => parts.flatMap((part) => ["", ...part[key]]);
  return ["## Summary", ...joined("summary"), "", "## Fix", ...joined("fix")].join("\n");
}
