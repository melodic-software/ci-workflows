"use strict";

const fs = require("node:fs");
const path = require("node:path");

const SWEEP_READY_ISSUES_QUERY =
  "query($owner: String!, $repo: String!, $cursor: String) { repository(owner: $owner, name: $repo) { issues(states: OPEN, first: 100, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { number issueFieldValues(first: 20) { nodes { ... on IssueFieldSingleSelectValue { name field { ... on IssueFieldSingleSelect { name } } } } } } } } }";

function writeJson(file, value, indent) {
  fs.writeFileSync(file, JSON.stringify(value, null, indent), "utf8");
}

async function preflightSweepEnablement({
  github,
  context,
  core,
  env = process.env,
}) {
  const configPath = (env.CONFIG_PATH || ".factory.json").replace(/^\.\//u, "");
  const ref = env.BASE_BRANCH || "main";
  let enabled = "false";
  try {
    const res = await github.rest.repos.getContent({
      ...context.repo,
      path: configPath,
      ref,
    });
    if (!Array.isArray(res.data) && typeof res.data?.content === "string") {
      const text = Buffer.from(res.data.content, "base64").toString("utf8");
      const parsed = JSON.parse(text);
      const resolvedEnabled =
        parsed?.routing?.stages?.sweep?.enabled ??
        parsed?.stages?.sweep?.enabled ??
        false;
      enabled = resolvedEnabled === true ? "true" : "false";
    }
  } catch (err) {
    if (err?.status !== 404 && err?.response?.status !== 404) {
      enabled = "true";
    }
  }
  core.setOutput("enabled", enabled);
}

async function measureSweepWindow({
  github,
  context,
  core,
  env = process.env,
}) {
  const commits = await github.rest.repos.listCommits({
    ...context.repo,
    sha: env.BASE_BRANCH || "main",
    per_page: 50,
  });
  const windowCommits = [];
  let lastSweepTimestampIso = "";
  for (const item of commits.data) {
    const title = (item.commit?.message || "").split("\n")[0] || "";
    if (/^chore\(sweep\):/u.test(title)) {
      lastSweepTimestampIso =
        item.commit?.committer?.date || item.commit?.author?.date || "";
      break;
    }
    windowCommits.push({ sha: item.sha, title });
  }
  let readyCount = 0;
  let cursor = null;
  for (let page = 0; page < 20; page += 1) {
    const data = await github.graphql(SWEEP_READY_ISSUES_QUERY, {
      owner: context.repo.owner,
      repo: context.repo.repo,
      cursor,
    });
    const conn = data?.repository?.issues;
    for (const node of conn?.nodes || []) {
      const isReady = (node?.issueFieldValues?.nodes || []).some(
        (f) =>
          String(f?.field?.name || "")
            .trim()
            .toLowerCase() === "work status" &&
          String(f?.name || "")
            .trim()
            .toLowerCase() === "agent-ready",
      );
      if (isReady) readyCount += 1;
    }
    if (!conn?.pageInfo?.hasNextPage || !conn?.pageInfo?.endCursor) break;
    cursor = conn.pageInfo.endCursor;
  }
  const openPrs = await github.rest.pulls.list({
    ...context.repo,
    state: "open",
    head: `${context.repo.owner}:chore/sweep-simplify`,
    per_page: 1,
  });
  const hasOpenSweepPr = openPrs.data.length > 0;
  core.setOutput("merges-since-sweep", String(windowCommits.length));
  core.setOutput("open-sweep-pr", String(hasOpenSweepPr));
  core.setOutput("last-sweep-timestamp", lastSweepTimestampIso);
  core.setOutput(
    "context-artifact",
    `factory-sweep-context-${env.RUN_ATTEMPT}`,
  );
  writeJson(
    env.CONTEXT_FILE,
    {
      kind: "sweep-simplify",
      base_branch: env.BASE_BRANCH || "main",
      merges_since_sweep: windowCommits.length,
      last_sweep_timestamp: lastSweepTimestampIso,
      commits: windowCommits,
    },
    2,
  );
  writeJson(env.CADENCE_FILE, {
    mergesSinceSweep: windowCommits.length,
    lastSweepTimestampIso,
    hasOpenSweepPr,
  });
  writeJson(env.CONWIP_FILE, {
    enabled: env.CONWIP_ENABLED === "true",
    readyCount,
    lowWater: Number(env.LOW_WATER || 10),
    highWater: Number(env.HIGH_WATER || 25),
    bypassLabels: JSON.parse(env.BYPASS_LABELS || "[]"),
  });
}

async function openSweepPullRequest({
  github,
  context,
  core,
  env = process.env,
}) {
  let status = "clean";
  let prNumber = "";
  let summary = "No simplifications needed";
  if (env.ARTIFACT_NAME) {
    const filePath = path.join(env.OUTPUT_DIR, env.ARTIFACT_NAME);
    if (fs.existsSync(filePath)) {
      const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
      status = String(data.status || "clean");
      summary = String(data.summary || summary);
    }
  }
  if (env.PUSHED === "true" && env.BRANCH) {
    const existing = await github.rest.pulls.list({
      ...context.repo,
      head: `${context.repo.owner}:${env.BRANCH}`,
      state: "open",
    });
    if (existing.data.length > 0) {
      prNumber = String(existing.data[0].number);
    } else {
      const pr = await github.rest.pulls.create({
        ...context.repo,
        title: "chore(sweep): batch simplify recent merges",
        head: env.BRANCH,
        base: env.BASE_BRANCH || "main",
        body: `No related issue: periodic post-merge batch simplification sweep.\n\n## Summary\n\n${summary}\n\n## Fix\n\nApplies behavior-preserving batch simplifications produced by the sweep lane.\n\n## Verification\n\nVerified inside the isolated sweep leg prior to patch export.\n\n## Related\n\nPeriodic sweep triggered by Factory Sweep.\n`,
      });
      prNumber = String(pr.data.number);
    }
    status = "changes-proposed";
  }
  core.setOutput("sweep-status", status);
  core.setOutput("pr-number", prNumber);
}

async function collectBufferedFindings({
  github,
  context,
  core,
  env = process.env,
}) {
  const openIssues = await github.rest.issues.listForRepo({
    ...context.repo,
    state: "open",
    per_page: 100,
  });
  const buffered = openIssues.data.filter(
    (item) =>
      !item.pull_request &&
      item.labels.some((l) => {
        const name = typeof l === "string" ? l : l.name || "";
        return name === "findings-buffer" || name === "admission-deferred";
      }),
  );
  const findings = buffered.map((item) => ({
    id: `issue-${item.number}`,
    ruleId: (
      item.labels
        .map((l) => (typeof l === "string" ? l : l.name || ""))
        .find((n) => n.startsWith("rule:")) || "buffered-smell"
    ).replace(/^rule:/u, ""),
    category: "sweep-buffer",
    path: "repo",
    message: item.title || "",
  }));
  const rawScopePaths = JSON.parse(
    env.SCOPE_MEMORY_PATHS || '[".out-of-scope","SCOPE.md"]',
  );
  const scopeMemoryPaths = Array.isArray(rawScopePaths)
    ? rawScopePaths.filter((p) => typeof p === "string" && p.trim() !== "")
    : [];
  const workspaceRoot = fs.realpathSync(process.cwd());
  const scopeFiles = {};
  for (const rawEntry of scopeMemoryPaths) {
    const candidate = path.resolve(workspaceRoot, rawEntry);
    if (!fs.existsSync(candidate)) continue;
    const realCandidate = fs.realpathSync(candidate);
    const relCandidate = path.relative(workspaceRoot, realCandidate);
    if (
      !relCandidate ||
      relCandidate.startsWith("..") ||
      path.isAbsolute(relCandidate)
    ) {
      continue;
    }
    const stat = fs.statSync(realCandidate);
    if (stat.isFile()) {
      scopeFiles[relCandidate.split(path.sep).join("/")] = fs.readFileSync(
        realCandidate,
        "utf8",
      );
    } else if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(realCandidate)) {
        if (!entry.endsWith(".md")) continue;
        const child = fs.realpathSync(path.join(realCandidate, entry));
        const relChild = path.relative(workspaceRoot, child);
        if (!relChild || relChild.startsWith("..") || path.isAbsolute(relChild))
          continue;
        if (fs.statSync(child).isFile()) {
          scopeFiles[relChild.split(path.sep).join("/")] = fs.readFileSync(
            child,
            "utf8",
          );
        }
      }
    }
  }
  writeJson(env.PAYLOAD_FILE, {
    findings,
    threshold: Number(env.THRESHOLD || 3),
    scopeMemoryPaths,
    scopeFiles,
  });
  core.setOutput("buffered-count", String(buffered.length));
}

async function emitSweepProposals({
  github,
  context,
  core,
  env = process.env,
}) {
  const drafts = JSON.parse(env.PROPOSALS_JSON || "[]");
  const parsedCap = Number(env.MAX_PROPOSALS || 5);
  const maxProposals =
    Number.isFinite(parsedCap) && parsedCap > 0
      ? Math.min(5, Math.trunc(parsedCap))
      : 5;
  let opened = 0;
  let deduped = 0;
  if (Array.isArray(drafts) && drafts.length > 0) {
    const openIssues = await github.paginate(github.rest.issues.listForRepo, {
      ...context.repo,
      state: "open",
      per_page: 100,
    });
    for (const draft of drafts) {
      const alreadyOpen = openIssues.some(
        (item) =>
          !item.pull_request &&
          typeof item.body === "string" &&
          item.body.includes(draft.marker),
      );
      if (alreadyOpen) {
        deduped += 1;
        continue;
      }
      if (opened >= maxProposals) break;
      await github.rest.issues.create({
        ...context.repo,
        title: String(
          draft.title || "chore(sweep): root-cause findings proposal",
        ),
        body: String(draft.body || draft.marker),
      });
      opened += 1;
    }
  }
  core.setOutput("proposals-opened", String(opened));
  core.setOutput("proposals-deduped", String(deduped));
}

module.exports = {
  collectBufferedFindings,
  emitSweepProposals,
  measureSweepWindow,
  openSweepPullRequest,
  preflightSweepEnablement,
};
