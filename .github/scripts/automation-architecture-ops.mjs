import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const MAX_ISSUE_PAGES = 3;

/**
 * Fetch open and recent architecture proposal issues for deterministic deduplication.
 */
export async function fetchOpenArchitectureIssues({
  github,
  context,
  core,
  env = process.env,
}) {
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
      for (const item of batch) {
        if (item.pull_request) continue;
        const labels = Array.isArray(item.labels)
          ? item.labels
              .map((label) =>
                typeof label === "string"
                  ? label
                  : label && typeof label.name === "string"
                    ? label.name
                    : "",
              )
              .filter(Boolean)
          : [];
        issues.push({
          number: item.number,
          title: item.title || "",
          state: item.state || state,
          body: typeof item.body === "string" ? item.body : "",
          labels,
        });
      }
      if (batch.length < 50) break;
    }
  }

  const outFile =
    env.EXISTING_ISSUES_FILE ||
    path.join(
      process.cwd(),
      ".automation-context",
      "existing-arch-issues.json",
    );
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, `${JSON.stringify(issues, null, 2)}\n`);
  core.setOutput("existing-issues-file", outFile);
  core.setOutput("open-issues-fetched", String(issues.length));
}

/**
 * Publish deduplicated Tier 2 architecture proposal issues and optional sticky summary.
 */
export async function publishArchitectureProposals({
  github,
  context,
  core,
  env = process.env,
}) {
  const { owner, repo } = context.repo;
  const rawProposals = env.PROPOSALS_JSON
    ? JSON.parse(env.PROPOSALS_JSON)
    : env.PROPOSALS_FILE && fs.existsSync(env.PROPOSALS_FILE)
      ? JSON.parse(fs.readFileSync(env.PROPOSALS_FILE, "utf8"))
      : [];
  const proposals = Array.isArray(rawProposals) ? rawProposals : [];
  const created = [];

  for (const item of proposals) {
    if (
      !item ||
      typeof item.issueTitle !== "string" ||
      typeof item.issueBody !== "string"
    ) {
      continue;
    }
    const labels = Array.isArray(item.labels)
      ? item.labels.filter((l) => typeof l === "string" && l.trim() !== "")
      : [];
    const { data } = await github.rest.issues.create({
      owner,
      repo,
      title: item.issueTitle,
      body: item.issueBody,
      type: "Task",
      ...(labels.length > 0 ? { labels } : {}),
    });
    created.push({
      number: data.number,
      url: data.html_url,
      title: data.title,
    });
  }

  const summaryMarkdown =
    env.SUMMARY_MARKDOWN ||
    (env.SUMMARY_FILE && fs.existsSync(env.SUMMARY_FILE)
      ? fs.readFileSync(env.SUMMARY_FILE, "utf8")
      : "");
  const summaryIssueNumber = Number.parseInt(
    env.SUMMARY_ISSUE_NUMBER || "",
    10,
  );
  if (
    summaryMarkdown &&
    Number.isInteger(summaryIssueNumber) &&
    summaryIssueNumber > 0
  ) {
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

  core.setOutput("created-issues-count", String(created.length));
  core.setOutput("created-issues-json", JSON.stringify(created));
}
