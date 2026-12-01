"use strict";

const MAX_TITLE = 256;

function input(env, name) {
  return String(env[name] ?? "").trim();
}

function labelsOf(text) {
  return [...new Set(text.split(",").map((l) => l.trim()).filter(Boolean))];
}

async function findOpen(github, repo, title, labels) {
  const issues = await github.paginate(github.rest.issues.listForRepo, {
    ...repo,
    state: "open",
    per_page: 100,
    ...(labels.length ? { labels: labels[0] } : {}),
  });
  return issues.filter((i) => !i.pull_request && i.title === title);
}

async function run({ github, context, core, env = process.env }) {
  const title = input(env, "ISSUE_KEY");
  if (!title || title.length > MAX_TITLE || /[\r\n]/u.test(title))
    throw new Error(`key must be one line of 1-${MAX_TITLE} characters`);
  const failed = input(env, "FAILED");
  if (failed !== "true" && failed !== "false")
    throw new Error(`failed must be "true" or "false", not "${failed}"`);
  const labels = labelsOf(input(env, "LABELS"));
  const repo = context.repo;
  const runUrl = `${context.serverUrl}/${repo.owner}/${repo.repo}/actions/runs/${context.runId}`;
  const open = await findOpen(github, repo, title, labels);
  const [issue] = open;
  if (open.length > 1)
    core.warning(`${open.length} open issues are titled "${title}"; tracking #${issue.number}.`);

  let action = "none";
  let number = issue?.number;
  if (failed === "true") {
    const body = [input(env, "BODY"), `Failed run: ${runUrl}`].filter(Boolean).join("\n\n");
    if (issue) {
      await github.rest.issues.createComment({ ...repo, issue_number: number, body });
      action = "commented";
    } else {
      const created = await github.rest.issues.create({
        ...repo,
        title,
        body: `${body}\n\nThis issue closes itself when the next run passes.`,
        ...(labels.length ? { labels } : {}),
      });
      number = created.data.number;
      action = "opened";
    }
  } else if (issue) {
    await github.rest.issues.createComment({
      ...repo,
      issue_number: issue.number,
      body: `Passed: ${runUrl}`,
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

module.exports = { run };
