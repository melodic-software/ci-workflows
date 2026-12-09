"use strict";

const fs = require("node:fs");

async function fetchPrecheckContext({ github, context, env = process.env }) {
  const [prsRes, commitsRes] = await Promise.all([
    github.rest.pulls.list({ ...context.repo, state: "open", per_page: 50 }),
    github.rest.repos.listCommits({
      ...context.repo,
      sha: env.DEFAULT_BRANCH || "main",
      per_page: 30,
    }),
  ]);
  const openPullRequests = (prsRes.data || []).map((pr) => ({
    number: pr.number,
    authorLogin: pr.user?.login || "",
    title: pr.title || "",
    body: pr.body || "",
    headRef: pr.head?.ref || "",
    isDraft: Boolean(pr.draft),
  }));
  const recentCommits = (commitsRes.data || []).map((c) => ({
    sha: c.sha || "",
    message: c.commit?.message || "",
  }));
  const issueNumber = Number(env.ISSUE_NUMBER || env.SELECTED_ISSUE);
  fs.writeFileSync(
    env.PRECHECK_INPUT,
    JSON.stringify({ issueNumber, openPullRequests, recentCommits }),
    "utf8",
  );
}

module.exports = { fetchPrecheckContext };
