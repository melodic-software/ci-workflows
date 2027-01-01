"use strict";

const fs = require("node:fs");
const path = require("node:path");

const { findMarked, markerFor, run: reportFailure } = require("../report-failure-issue/report.cjs");
const { markers } = require("../select-model-credential/gate.cjs");
const { watch } = require("../report-api-budget/api-budget.cjs");

const DAY_MS = 86_400_000;

const nameFor = (fingerprint) => `harness-problem-${fingerprint}`;
const asCode = (text) => {
  const line = String(text).replaceAll("`", "'").replace(/\s+/gu, " ");
  return `\`${line.replaceAll("<!--", "<! --").replaceAll("-->", "-- >")}\``;
};

function stage({ core, env }) {
  const { fingerprint } = JSON.parse(env.PROBLEM);
  const file = path.join(env.RUNNER_TEMP, "harness-problem.json");
  fs.writeFileSync(file, env.PROBLEM);
  core.setOutput("name", nameFor(fingerprint));
  core.setOutput("path", file);
}

async function lastClosedAt(github, repo, marker, since) {
  const issues = await github.paginate(github.rest.issues.listForRepo, {
    ...repo,
    state: "closed",
    since: new Date(since).toISOString(),
    per_page: 100,
  });
  const closed = issues.filter(
    ({ user, body }) => user?.type === "Bot" && String(body ?? "").includes(marker),
  );
  return Math.max(since, ...closed.map((issue) => Date.parse(issue.closed_at)));
}

function describeProblem({ stage, category, summary }) {
  return [
    `- Stage: ${asCode(stage)}`,
    `- Category: ${asCode(category)}`,
    `- Latest report, in the words of the agent: ${asCode(summary)}`,
  ].join("\n");
}

function recurringBody(problem, { runs, windowDays, runsUrl }) {
  return [
    `Agents in ${runs.length} runs within ${windowDays} days reported a problem with ${asCode(problem.subject)} in their task or environment.`,
    describeProblem(problem),
    "Runs that reported it:",
    runs.map((run) => `- ${runsUrl}/${run}`).join("\n"),
  ].join("\n\n");
}

async function openIssue({ github, context, core, env, problem, body, closes }) {
  const { issue } = await reportFailure({
    github,
    context,
    core,
    issue: null,
    wording: { run: "Opened by run", closes },
    env: {
      ISSUE_KEY: `Fix the harness problem with ${problem.subject}`,
      ISSUE_MARKER: nameFor(problem.fingerprint),
      FAILED: "true",
      ISSUE_GOAL: `No agent run has the problem with ${asCode(problem.subject)} any more, so that it no longer stops or slows their work.`,
      BODY: body,
      STANDARDS_DIR: env.STANDARDS_DIR,
    },
  });
  return issue;
}

async function reportStop({ github, context, core, env, problem, buildLabel }) {
  const marker = markerFor(nameFor(problem.fingerprint));
  const [open] = await findMarked(github, context.repo, marker);
  if (open) return open.number;
  return await openIssue({
    github,
    context,
    core,
    env,
    problem,
    body: [
      `A build stopped because of a problem with ${asCode(problem.subject)} in its task or environment.`,
      describeProblem(problem),
    ].join("\n\n"),
    closes: `A workflow opened this issue without a model. Later reports add nothing here, but each issue whose build this problem stopped links to this one. Close it once the cause is fixed, then add the label ${asCode(buildLabel)} to those issues again.`,
  });
}

async function report({ github, context, core, env, now = Date.now() }) {
  watch(github, "github-token");
  const problem = JSON.parse(env.PROBLEM);
  const { threshold, windowDays } = JSON.parse(env.SETTINGS);
  const { repo, runId, serverUrl } = context;
  const name = nameFor(problem.fingerprint);
  const { data } = await github.rest.actions.listArtifactsForRepo({ ...repo, name, per_page: 100 });
  const runsSince = (sinceMs) => [
    ...new Set([...markers(data.artifacts, name, sinceMs).map(({ run }) => run), runId]),
  ];
  const windowStart = now - windowDays * DAY_MS;
  if (runsSince(windowStart).length < threshold) return;

  const marker = markerFor(name);
  if ((await findMarked(github, repo, marker)).length > 0) return;
  const runs = runsSince(await lastClosedAt(github, repo, marker, windowStart));
  if (runs.length < threshold) return;

  await openIssue({
    github,
    context,
    core,
    env,
    problem,
    body: recurringBody(problem, {
      runs,
      windowDays,
      runsUrl: `${serverUrl}/${repo.owner}/${repo.repo}/actions/runs`,
    }),
    closes: `A workflow opened this issue without a model, because ${threshold} runs named the same subject. Later reports add nothing here. Close it once the cause is fixed: a new issue then needs ${threshold} new runs.`,
  });
}

const COMMANDS = { stage, report };

async function run({ env = process.env, ...rest }) {
  await COMMANDS[env.COMMAND]({ env, ...rest });
}

module.exports = { asCode, reportStop, run };
