"use strict";

const { renderIssueBody } = require("#automation-core/presentation");
const { readTextNames } = require("#automation-core/text-rules");

const { watch } = require("../report-api-budget/api-budget.cjs");

const MAX_TITLE = 256;
const MARKER_PREFIX = "<!-- report-failure-issue:";
const DEFAULT_ISSUE_TYPE = "Task";
const ISSUE_TYPES = new Set(["Task", "Bug", "Feature"]);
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

async function listOpenByBots(github, repo, labels) {
  const issues = await github.paginate(github.rest.issues.listForRepo, {
    ...repo,
    state: "open",
    per_page: 100,
    ...(labels.length ? { labels: labels[0] } : {}),
  });
  return issues.filter((i) => !i.pull_request && i.user?.type === "Bot");
}

async function findMarked(github, repo, marker) {
  const issues = await listOpenByBots(github, repo, []);
  return issues.filter((i) => String(i.body ?? "").includes(marker));
}

async function findOpen(github, repo, marker, key, labels) {
  const issues = await listOpenByBots(github, repo, labels);
  const byMarker = issues.filter((i) => String(i.body ?? "").includes(marker));
  if (byMarker.length > 0) return byMarker;
  return issues.filter((i) => !String(i.body ?? "").includes(MARKER_PREFIX) && i.title === key);
}

function sanitizeBodyMarkdown(text) {
  return String(text ?? "").replace(/^#(\d+)\b/gmu, "Issue #$1");
}

function buildIssueBody(request, runUrl, wording) {
  const { summary, motivation, title, rawBody, marker, standardsDir } = request;
  const body = renderIssueBody(
    {
      summary: summary || `The check behind "${title}" has nothing to report any more.`,
      motivation: motivation || "Until then, the problem that the check reports stays open.",
      text: sanitizeBodyMarkdown(rawBody),
      source: `${wording.run}: ${runUrl}\n\n${wording.closes}`,
    },
    readTextNames(standardsDir).issue,
  );
  return `${body}\n\n${marker}`;
}

function readFlag(env, variable, name, fallback = "") {
  const value = input(env, variable) || fallback;
  if (value !== "true" && value !== "false")
    throw new Error(`${name} must be "true" or "false", not "${value}"`);
  return value === "true";
}

function readIssueType(env) {
  const value = input(env, "ISSUE_TYPE") || DEFAULT_ISSUE_TYPE;
  if (!ISSUE_TYPES.has(value)) {
    throw new Error(`issue-type must be one of ${[...ISSUE_TYPES].join(", ")}, not "${value}"`);
  }
  return value;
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
    issueType: readIssueType(env),
    summary: input(env, "ISSUE_SUMMARY"),
    motivation: input(env, "ISSUE_MOTIVATION"),
    rawBody: input(env, "BODY"),
    standardsDir: env.STANDARDS_DIR,
  };
}

async function recordFailure({ github, repo, issue, request, runUrl, wording }) {
  const { title, markerOnly, labels, issueType, rawBody } = request;
  if (!issue) {
    const created = await github.rest.issues.create({
      ...repo,
      title,
      body: buildIssueBody(request, runUrl, wording),
      type: issueType,
      ...(labels.length ? { labels } : {}),
    });
    return { action: "opened", issue: created.data.number };
  }
  if (markerOnly) {
    await github.rest.issues.update({
      ...repo,
      issue_number: issue.number,
      body: buildIssueBody(request, runUrl, wording),
    });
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

function trackFirst({ core, issues, markerId }) {
  const [issue] = issues;
  if (issues.length > 1)
    core.warning(`${issues.length} open issues match "${markerId}"; tracking #${issue.number}.`);
  return issue;
}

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

async function runWithBudget({ github, context, core }) {
  watch(github, "github-token");
  return await run({ github, context, core });
}

module.exports = {
  findMarked,
  labelsOf,
  listOpenByBots,
  markerFor,
  run,
  runWithBudget,
  trackFirst,
};
