"use strict";

const fs = require("node:fs");
const path = require("node:path");

const { findMarked, markerFor, run: reportFailure } = require("../report-failure-issue/report.cjs");
const { markers } = require("../select-model-credential/gate.cjs");
const { watch } = require("../report-api-budget/api-budget.cjs");

const DAY_MS = 86_400_000;
const MAX_PROBLEMS_PER_RUN = 5;
const FINGERPRINT = /^[0-9a-f]{16}$/u;

const nameFor = (fingerprint) => `harness-problem-${fingerprint}`;
const asCode = (text) => {
  const line = String(text).replaceAll("`", "'").replace(/\s+/gu, " ");
  return `\`${line.replaceAll("<!--", "<! --").replaceAll("-->", "-- >")}\``;
};

function collect({ core, env }) {
  const problems = new Map();
  for (const file of fs.readdirSync(env.REPORTS_DIR).sort()) {
    const reports = JSON.parse(fs.readFileSync(path.join(env.REPORTS_DIR, file), "utf8"));
    for (const problem of reports) {
      const { fingerprint } = problem;
      if (FINGERPRINT.test(fingerprint) && !problems.has(fingerprint)) {
        problems.set(fingerprint, problem);
      }
    }
  }
  const listed = [...problems.values()].slice(0, MAX_PROBLEMS_PER_RUN);
  core.setOutput("problems", listed.length === 0 ? "" : JSON.stringify(listed));
}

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
    creator: "github-actions[bot]",
    since: new Date(since).toISOString(),
    per_page: 100,
  });
  const closed = issues.filter((issue) => String(issue.body ?? "").includes(marker));
  return Math.max(since, ...closed.map((issue) => Date.parse(issue.closed_at)));
}

function issueBody({ stage, category, subject, summary }, { runs, windowDays, runsUrl }) {
  return [
    "## Summary",
    `Agents in ${runs.length} runs within ${windowDays} days reported a problem with ${asCode(subject)} in their task or environment.`,
    [
      `- Stage: ${asCode(stage)}`,
      `- Category: ${asCode(category)}`,
      `- Latest report, in the words of the agent: ${asCode(summary)}`,
    ].join("\n"),
    "## Evidence",
    runs.map((run) => `- ${runsUrl}/${run}`).join("\n"),
  ].join("\n\n");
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

  await reportFailure({
    github,
    context,
    core,
    issue: null,
    wording: {
      run: "Opened by run",
      closes: `A workflow opened this issue without a model, because ${threshold} runs named the same subject. Later reports add nothing here. Close it once the cause is fixed: a new issue then needs ${threshold} new runs.`,
    },
    env: {
      ISSUE_KEY: `Fix the harness problem with ${problem.subject}`,
      ISSUE_MARKER: name,
      FAILED: "true",
      BODY: issueBody(problem, {
        runs,
        windowDays,
        runsUrl: `${serverUrl}/${repo.owner}/${repo.repo}/actions/runs`,
      }),
    },
  });
}

const COMMANDS = { collect, stage, report };

async function run({ env = process.env, ...rest }) {
  await COMMANDS[env.COMMAND]({ env, ...rest });
}

module.exports = { run };
