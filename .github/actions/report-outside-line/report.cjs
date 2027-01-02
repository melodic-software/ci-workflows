"use strict";

const fs = require("node:fs");

const {
  labelsOf,
  listOpenByBots,
  markerFor,
  run: reportFailure,
} = require("../report-failure-issue/report.cjs");
const { watch } = require("../report-api-budget/api-budget.cjs");

const MARKER_ID = "version-bump-outside-line: ";
const VALID_OUTPUT_MODES = new Set(["digest", "issue"]);
const WORDING = {
  run: "Reported by run",
  closes: "This issue closes itself when a run finds no such release for the group.",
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
  return issues.flatMap((issue) => pattern.exec(String(issue.body ?? ""))?.[1] ?? []);
}

async function namesAll(github, repo, issue, releases) {
  const allIn = (texts) =>
    releases.every((release) => texts.some((text) => String(text ?? "").includes(release)));
  if (allIn([issue.body])) return true;
  const comments = await github.paginate(github.rest.issues.listComments, {
    ...repo,
    issue_number: issue.number,
    per_page: 100,
  });
  const byBots = comments.filter(({ user }) => user?.type === "Bot");
  return allIn([issue.body, ...byBots.map(({ body }) => body)]);
}

function resolveOutputMode(raw) {
  const value = raw === undefined || raw === null || raw === "" ? "digest" : String(raw).trim();
  if (!VALID_OUTPUT_MODES.has(value)) {
    throw new Error(`Invalid output-mode ${JSON.stringify(value)}; expected "digest" or "issue".`);
  }
  return value;
}

const escapeCell = (value) =>
  String(value ?? "")
    .replaceAll("\\", "\\\\")
    .replaceAll("|", "\\|")
    .replaceAll("`", "\\`")
    .replaceAll(/\r?\n/gu, " ");

function formatDigest({ rows, unfinishedGroups }) {
  const unfinished = new Set(unfinishedGroups);
  const groups = [...new Set(rows.map((row) => row.group))];
  const telemetry = {
    kind: "version-bump-outside-line-digest",
    outputMode: "digest",
    outsideLineCount: rows.length,
    groupCount: groups.length,
    unfinishedGroups: [...unfinished],
    items: rows.map((row) => ({
      group: row.group,
      tool: row.tool,
      current: row.current ?? null,
      outsideLinePastCooldown: row.outsideLinePastCooldown,
      file: row.file,
      policy: row.policy,
      unfinished: unfinished.has(row.group),
    })),
  };

  const lines = ["### Version Bump Outside-Line Digest", ""];
  if (rows.length === 0) {
    lines.push("No releases outside their allowed policy line past cooldown.", "");
  } else {
    lines.push(
      "| Group | Tool | Current | Outside-Line (Past Cooldown) | Pin File | Policy | Unfinished |",
      "|---|---|---|---|---|---|---|",
      ...rows.map(
        (row) =>
          `| \`${escapeCell(row.group)}\` | \`${escapeCell(row.tool)}\` | \`${escapeCell(row.current ?? "")}\` | \`${escapeCell(row.outsideLinePastCooldown)}\` | \`${escapeCell(row.file)}\` | \`${escapeCell(row.policy)}\` | ${unfinished.has(row.group) ? "yes" : "no"} |`,
      ),
      "",
    );
  }
  lines.push(
    "_Note: when switching from `issue` to `digest` mode, close any pre-existing open outside-line issues once by hand or set `output-mode` to `issue`._",
    "",
    "```json",
    JSON.stringify(telemetry, null, 2),
    "```",
    "",
  );
  return { markdown: `${lines.join("\n")}\n`, telemetry };
}

async function writeDigestSummary({ core, env, markdown }) {
  if (
    core?.summary &&
    typeof core.summary.addRaw === "function" &&
    typeof core.summary.write === "function"
  ) {
    await core.summary.addRaw(markdown).write();
    return true;
  }
  if (env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, markdown, "utf8");
    return true;
  }
  return false;
}

async function run({ github, context, core, env = process.env }) {
  const outputMode = resolveOutputMode(env.OUTPUT_MODE);
  const rows = JSON.parse(env.OUTSIDE_LINE);
  const unfinishedGroups = JSON.parse(env.UNFINISHED_GROUPS);
  const setOutput = (name, value) => core?.setOutput?.(name, String(value));

  setOutput("output-mode", outputMode);
  setOutput("outside-line-count", rows.length);

  if (outputMode === "digest") {
    const { markdown, telemetry } = formatDigest({ rows, unfinishedGroups });
    const digestWritten = await writeDigestSummary({ core, env, markdown });
    setOutput("digest-written", digestWritten);
    return { outputMode, outsideLineCount: rows.length, digestWritten, telemetry, markdown };
  }

  watch(github, "github-token");
  const outside = Map.groupBy(rows, (row) => row.group);
  const unfinished = new Set(unfinishedGroups);
  const repo = context.repo;
  const issues = await listOpenByBots(github, repo, labelsOf(env.LABELS ?? ""));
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
        ISSUE_SUMMARY: `Each release of ${group} outside its allowed line is reviewed.`,
        ISSUE_MOTIVATION: "Without a review, the pin falls behind unnoticed.",
        BODY: body,
        LABELS: env.LABELS,
        STANDARDS_DIR: env.STANDARDS_DIR,
      },
    });

  for (const [group, groupRows] of outside) {
    const releases = groupRows.map(releaseLine);
    const issue = issueFor(issues, group);
    const settled =
      issue && (unfinished.has(group) || (await namesAll(github, repo, issue, releases)));
    if (!settled) await report(group, true, issueBody(releases, groupRows[0].policy));
  }
  for (const group of trackedGroups(issues)) {
    if (!outside.has(group) && !unfinished.has(group)) await report(group, false);
  }
  setOutput("digest-written", false);
  return { outputMode, outsideLineCount: rows.length, digestWritten: false };
}

module.exports = { formatDigest, resolveOutputMode, run };
