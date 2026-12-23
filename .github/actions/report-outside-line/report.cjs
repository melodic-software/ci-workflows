"use strict";

const {
  labelsOf,
  listOpen,
  markerFor,
  run: reportFailure,
} = require("../report-failure-issue/report.cjs");
const { watch } = require("../report-api-budget/api-budget.cjs");

const MARKER_ID = "version-bump-outside-line: ";
const WORDING = {
  run: "Reported by run",
  closes:
    "This issue closes itself when a run finds no such release for the group.",
  closed: "No such release for this group any more",
};
const ADVICE = [
  "Fix: read the release notes, then widen or remove `line` in the tool's entry of the version-bump policy file, so that the next run opens the pull request, or move the pin by hand.",
  "Not a fix: closing this issue (the next run opens it again), a longer cooldown, or deleting the policy entry. To stay on the present line, say why here and leave the issue open.",
].join("\n\n");

const releaseList = (rows) =>
  rows
    .map(
      ({ tool, file, outsideLinePastCooldown }) =>
        `- \`${tool}\` ${outsideLinePastCooldown}, pinned in \`${file}\``,
    )
    .join("\n");

const issueBody = (releases) =>
  `The policy's \`line\` keeps the version bump from taking these releases, and each is past its cooldown:\n\n${releases}\n\n${ADVICE}`;

const issueFor = (issues, group) => {
  const marker = markerFor(`${MARKER_ID}${group}`);
  return issues.find((issue) => String(issue.body ?? "").includes(marker));
};

function trackedGroups(issues) {
  const pattern = new RegExp(markerFor(`${MARKER_ID}(.+?)`), "u");
  return issues.flatMap(
    (issue) => pattern.exec(String(issue.body ?? ""))?.[1] ?? [],
  );
}

async function names(github, repo, issue, releases) {
  if (issue.body.includes(releases)) return true;
  const comments = await github.paginate(github.rest.issues.listComments, {
    ...repo,
    issue_number: issue.number,
    per_page: 100,
  });
  return comments.some(({ body }) => String(body ?? "").includes(releases));
}

async function run({ github, context, core, env = process.env }) {
  watch(github, "github-token");
  const outside = Map.groupBy(JSON.parse(env.OUTSIDE_LINE), (row) => row.group);
  const unfinished = new Set(JSON.parse(env.UNFINISHED_GROUPS));
  const repo = context.repo;
  const issues = await listOpen(github, repo, labelsOf(env.LABELS ?? ""));
  const report = (group, failed, body = "") =>
    reportFailure({
      github,
      context,
      core,
      wording: WORDING,
      env: {
        ISSUE_KEY: `Review the release of ${group} outside its allowed line`,
        ISSUE_MARKER: `${MARKER_ID}${group}`,
        FAILED: String(failed),
        BODY: body,
        LABELS: env.LABELS,
      },
    });

  for (const [group, rows] of outside) {
    const releases = releaseList(rows);
    const issue = issueFor(issues, group);
    const settled =
      issue &&
      (unfinished.has(group) || (await names(github, repo, issue, releases)));
    if (!settled) await report(group, true, issueBody(releases));
  }
  for (const group of trackedGroups(issues)) {
    if (!outside.has(group) && !unfinished.has(group))
      await report(group, false);
  }
}

module.exports = { run };
