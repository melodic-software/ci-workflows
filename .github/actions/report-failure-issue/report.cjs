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

/**
 * Open issues that a bot filed with this marker, whatever their labels. Anyone
 * can paste a marker into an issue of a public repository, but only an
 * installed App files one as a bot.
 */
async function findMarked(github, repo, marker) {
  const issues = await listOpen(github, repo, []);
  return issues.filter((i) => i.user?.type === "Bot" && String(i.body ?? "").includes(marker));
}

async function findOpen(github, repo, marker, key, labels) {
  const realIssues = await listOpen(github, repo, labels);
  const byMarker = realIssues.filter((i) => String(i.body ?? "").includes(marker));
  if (byMarker.length > 0) return byMarker;
  return realIssues.filter((i) => !String(i.body ?? "").includes(MARKER_PREFIX) && i.title === key);
}

function sanitizeBodyMarkdown(text) {
  return String(text ?? "").replace(/^#(\d+)\b/gmu, "Issue #$1");
}

function buildIssueBody(rawBody, title, runUrl, marker, wording) {
  const sanitized = sanitizeBodyMarkdown(rawBody).trim();
  const hasH2 = /^\s*##\s+/mu.test(sanitized);
  const content = hasH2 ? sanitized : `## Summary\n\n${sanitized || sanitizeBodyMarkdown(title)}`;
  const heading = /^\s*##\s+Evidence\b/imu.test(sanitized) ? "" : "## Evidence\n\n";
  return `${content}\n\n${heading}${wording.run}: ${runUrl}\n\n${wording.closes}\n\n${marker}`;
}

function readFlag(env, variable, name, fallback = "") {
  const value = input(env, variable) || fallback;
  if (value !== "true" && value !== "false")
    throw new Error(`${name} must be "true" or "false", not "${value}"`);
  return value === "true";
}

function readRequest(env) {
  const key = input(env, "ISSUE_KEY");
  validateOneLine(key, "key");
  const title = input(env, "ISSUE_TITLE") || key;
  validateOneLine(title, "title");
  const markerId = input(env, "ISSUE_MARKER") || key;
  validateOneLine(markerId, "marker");
  return {
    key,
    title,
    markerId,
    marker: markerFor(markerId),
    failed: readFlag(env, "FAILED", "failed"),
    markerOnly: readFlag(env, "MARKER_ONLY", "MARKER_ONLY", "false"),
    labels: labelsOf(input(env, "LABELS")),
    rawBody: input(env, "BODY"),
  };
}

async function recordFailure({ github, repo, issue, request, runUrl, wording }) {
  const { title, marker, markerOnly, labels, rawBody } = request;
  const body = buildIssueBody(rawBody, title, runUrl, marker, wording);
  if (!issue) {
    const created = await github.rest.issues.create({
      ...repo,
      title,
      body,
      ...(labels.length ? { labels } : {}),
    });
    return { action: "opened", issue: created.data.number };
  }
  if (markerOnly) {
    await github.rest.issues.update({ ...repo, issue_number: issue.number, body });
    return { action: "updated", issue: issue.number };
  }
  await github.rest.issues.createComment({
    ...repo,
    issue_number: issue.number,
    body: [sanitizeBodyMarkdown(rawBody), `${wording.run}: ${runUrl}`].filter(Boolean).join("\n\n"),
  });
  return { action: "commented", issue: issue.number };
}

async function recordPass({ github, repo, issue, runUrl, wording }) {
  if (!issue) return { action: "none", issue: undefined };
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
  return { action: "closed", issue: issue.number };
}

/** The issue to track among the open ones that match, or `undefined` when none does. */
function trackFirst({ core, issues, markerId }) {
  const [issue] = issues;
  if (issues.length > 1)
    core.warning(`${issues.length} open issues match "${markerId}"; tracking #${issue.number}.`);
  return issue;
}

/**
 * A caller that already searched passes what it found as `issue`, `null` for no
 * issue. Then nothing is searched again, so no other issue can be written.
 */
async function run({ github, context, core, env = process.env, wording = FAILURE_WORDING, issue }) {
  const request = readRequest(env);
  const { key, markerId, marker, markerOnly, labels, failed } = request;
  const repo = context.repo;
  const runUrl = `${context.serverUrl}/${repo.owner}/${repo.repo}/actions/runs/${context.runId}`;
  const search = () =>
    markerOnly ? findMarked(github, repo, marker) : findOpen(github, repo, marker, key, labels);
  const tracked =
    issue === undefined ? trackFirst({ core, issues: await search(), markerId }) : issue;
  const record = failed ? recordFailure : recordPass;
  const result = await record({ github, repo, issue: tracked, request, runUrl, wording });
  core.setOutput("issue", result.issue ? String(result.issue) : "");
  core.setOutput("action", result.action);
  return result;
}

async function runWithBudget({ github, context, core, actionPath }) {
  const path = require("node:path");
  require(path.join(actionPath, "..", "report-api-budget", "api-budget.cjs")).watch(
    github,
    "github-token",
  );
  return await run({ github, context, core });
}

module.exports = { findMarked, labelsOf, listOpen, markerFor, run, runWithBudget, trackFirst };
