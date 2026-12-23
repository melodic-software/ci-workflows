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

const releaseLine = ({ tool, file, outsideLinePastCooldown }) =>
  `- \`${tool}\` ${outsideLinePastCooldown}, pinned in \`${file}\``;

const issueBody = (releases, policy) =>
  [
    `\`line\` in \`${policy}\` keeps the version bump from taking these releases, and each is past its cooldown:`,
    releases.join("\n"),
    "Fix: read the release notes, then move the pin by hand in one pull request, version and checksums together, and leave `line` as it is. Choose a wider `line` only if the tool should take every such release from now on without this review.",
    "Not a fix: removing `line` (it allows every release), a longer cooldown, deleting the policy entry, or closing this issue (the next run opens it again). To stay on the present line, say why here and leave the issue open.",
  ].join("\n\n");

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

async function namesAll(github, repo, issue, releases) {
  const allIn = (texts) =>
    releases.every((release) =>
      texts.some((text) => String(text ?? "").includes(release)),
    );
  if (allIn([issue.body])) return true;
  const comments = await github.paginate(github.rest.issues.listComments, {
    ...repo,
    issue_number: issue.number,
    per_page: 100,
  });
  return allIn([issue.body, ...comments.map(({ body }) => body)]);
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
    const releases = rows.map(releaseLine);
    const issue = issueFor(issues, group);
    const settled =
      issue &&
      (unfinished.has(group) ||
        (await namesAll(github, repo, issue, releases)));
    if (!settled)
      await report(group, true, issueBody(releases, rows[0].policy));
  }
  for (const group of trackedGroups(issues)) {
    if (!outside.has(group) && !unfinished.has(group))
      await report(group, false);
  }
}

module.exports = { run };
