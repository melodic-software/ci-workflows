import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { isTrustedAutomationBotComment } from "#automation-core/code-hosting";

const MAX_ISSUE_PAGES = 3;

function architectureIssue(item, state) {
  const labels = Array.isArray(item.labels)
    ? item.labels
        .map((label) => (typeof label === "string" ? label : label?.name))
        .filter((name) => typeof name === "string" && name !== "")
    : [];
  return {
    number: item.number,
    title: item.title || "",
    state: item.state || state,
    body: typeof item.body === "string" ? item.body : "",
    labels,
    authorTrusted: isTrustedAutomationBotComment(item),
  };
}

export async function fetchOpenArchitectureIssues({ github, context, core, env = process.env }) {
  const { owner, repo } = context.repo;
  const issues = [];
  for (const state of ["open", "closed"]) {
    for (let page = 1; page <= MAX_ISSUE_PAGES; page += 1) {
      const { data } = await github.rest.issues.listForRepo({
        owner,
        repo,
        state,
        per_page: 50,
        page,
        sort: "updated",
        direction: "desc",
      });
      const batch = Array.isArray(data) ? data : [];
      issues.push(
        ...batch.filter((item) => !item.pull_request).map((item) => architectureIssue(item, state)),
      );
      if (batch.length < 50) break;
    }
  }

  const outFile =
    env.EXISTING_ISSUES_FILE ||
    path.join(process.cwd(), ".automation-context", "existing-arch-issues.json");
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, `${JSON.stringify(issues, null, 2)}\n`);
  core.setOutput("existing-issues-file", outFile);
  core.setOutput("open-issues-fetched", String(issues.length));
}

async function createProposalIssues(github, { owner, repo }, env) {
  const rawProposals = env.PROPOSALS_JSON
    ? JSON.parse(env.PROPOSALS_JSON)
    : env.PROPOSALS_FILE && fs.existsSync(env.PROPOSALS_FILE)
      ? JSON.parse(fs.readFileSync(env.PROPOSALS_FILE, "utf8"))
      : [];
  const proposals = Array.isArray(rawProposals) ? rawProposals : [];

  for (const item of proposals) {
    if (!item || typeof item.issueTitle !== "string" || typeof item.issueBody !== "string") {
      continue;
    }
    const labels = Array.isArray(item.labels)
      ? item.labels.filter((l) => typeof l === "string" && l.trim() !== "")
      : [];
    await github.rest.issues.create({
      owner,
      repo,
      title: item.issueTitle,
      body: item.issueBody,
      type: "Task",
      ...(labels.length > 0 ? { labels } : {}),
    });
  }
}

export async function publishArchitectureProposals({ github, context, env = process.env }) {
  const { owner, repo } = context.repo;
  await createProposalIssues(github, context.repo, env);
  const summaryMarkdown =
    env.SUMMARY_MARKDOWN ||
    (env.SUMMARY_FILE && fs.existsSync(env.SUMMARY_FILE)
      ? fs.readFileSync(env.SUMMARY_FILE, "utf8")
      : "");
  const summaryIssueNumber = Number.parseInt(env.SUMMARY_ISSUE_NUMBER || "", 10);
  if (summaryMarkdown && Number.isInteger(summaryIssueNumber) && summaryIssueNumber > 0) {
    await github.rest.issues.createComment({
      owner,
      repo,
      issue_number: summaryIssueNumber,
      body: summaryMarkdown,
    });
  }

  if (summaryMarkdown && env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `${summaryMarkdown}\n`);
  }
}
