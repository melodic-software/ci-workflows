"use strict";

const MAX_TITLE = 256;
const MARKER_PREFIX = "<!-- report-failure-issue:";
const FAILURE_WORDING = {
  run: "Failed run",
  closes: "This issue closes itself when the next run passes.",
  closed: "Passed",
};

function input(env, name) {
  return String(env[name] ?? "").trim();
}

function labelsOf(text) {
  return [
    ...new Set(
      text
        .split(",")
        .map((l) => l.trim())
        .filter(Boolean),
    ),
  ];
}

function validateOneLine(value, name) {
  if (!value || value.length > MAX_TITLE || /[\r\n]/u.test(value))
    throw new Error(`${name} must be one line of 1-${MAX_TITLE} characters`);
}

function markerFor(id) {
  if (id.includes("-->")) throw new Error('marker must not contain "-->"');
  return `${MARKER_PREFIX} ${id} -->`;
}

async function listOpen(github, repo, labels) {
  const issues = await github.paginate(github.rest.issues.listForRepo, {
    ...repo,
    state: "open",
    per_page: 100,
    ...(labels.length ? { labels: labels[0] } : {}),
  });
  return issues.filter((i) => !i.pull_request);
}

async function findOpen(github, repo, marker, key, labels) {
  const realIssues = await listOpen(github, repo, labels);
  const byMarker = realIssues.filter((i) =>
    String(i.body ?? "").includes(marker),
  );
  if (byMarker.length > 0) return byMarker;
  return realIssues.filter(
    (i) => !String(i.body ?? "").includes(MARKER_PREFIX) && i.title === key,
  );
}

function sanitizeBodyMarkdown(text) {
  return String(text ?? "").replace(/^#(\d+)\b/gmu, "Issue #$1");
}

function buildIssueBody(rawBody, title, runUrl, marker, wording) {
  const sanitized = sanitizeBodyMarkdown(rawBody).trim();
  const hasH2 = /^\s*##\s+/mu.test(sanitized);
  const content = hasH2
    ? sanitized
    : `## Summary\n\n${sanitized || sanitizeBodyMarkdown(title)}`;
  const heading = /^\s*##\s+Evidence\b/imu.test(sanitized)
    ? ""
    : "## Evidence\n\n";
  return `${content}\n\n${heading}${wording.run}: ${runUrl}\n\n${wording.closes}\n\n${marker}`;
}

async function run({
  github,
  context,
  core,
  env = process.env,
  wording = FAILURE_WORDING,
}) {
  const key = input(env, "ISSUE_KEY");
  validateOneLine(key, "key");
  const title = input(env, "ISSUE_TITLE") || key;
  validateOneLine(title, "title");
  const markerId = input(env, "ISSUE_MARKER") || key;
  validateOneLine(markerId, "marker");
  const marker = markerFor(markerId);
  const failed = input(env, "FAILED");
  if (failed !== "true" && failed !== "false")
    throw new Error(`failed must be "true" or "false", not "${failed}"`);
  const labels = labelsOf(input(env, "LABELS"));
  const repo = context.repo;
  const runUrl = `${context.serverUrl}/${repo.owner}/${repo.repo}/actions/runs/${context.runId}`;
  const open = await findOpen(github, repo, marker, key, labels);
  const [issue] = open;
  if (open.length > 1)
    core.warning(
      `${open.length} open issues match "${markerId}"; tracking #${issue.number}.`,
    );

  let action = "none";
  let number = issue?.number;
  if (failed === "true") {
    const rawBody = input(env, "BODY");
    const commentBody = [
      sanitizeBodyMarkdown(rawBody),
      `${wording.run}: ${runUrl}`,
    ]
      .filter(Boolean)
      .join("\n\n");
    if (issue) {
      await github.rest.issues.createComment({
        ...repo,
        issue_number: number,
        body: commentBody,
      });
      action = "commented";
    } else {
      const created = await github.rest.issues.create({
        ...repo,
        title,
        body: buildIssueBody(rawBody, title, runUrl, marker, wording),
        ...(labels.length ? { labels } : {}),
      });
      number = created.data.number;
      action = "opened";
    }
  } else if (issue) {
    await github.rest.issues.createComment({
      ...repo,
      issue_number: issue.number,
      body: `${wording.closed}: ${runUrl}`,
    });
    await github.rest.issues.update({
      ...repo,
      issue_number: issue.number,
      state: "closed",
      state_reason: "completed",
    });
    action = "closed";
  }
  core.setOutput("issue", number ? String(number) : "");
  core.setOutput("action", action);
  return { action, issue: number };
}

async function runWithBudget({ github, context, core, actionPath }) {
  const path = require("node:path");
  require(
    path.join(actionPath, "..", "report-api-budget", "api-budget.cjs"),
  ).watch(github, "github-token");
  return await run({ github, context, core });
}

module.exports = { labelsOf, listOpen, markerFor, run, runWithBudget };
