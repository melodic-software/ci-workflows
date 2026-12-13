import fs from "node:fs";
import process from "node:process";
import {
  extractFirstJsonFromZip,
  readLatestSimplifyCheckpoint,
  SIMPLIFY_CHECKPOINT_ARTIFACT_NAME,
} from "./automation-simplify-checkpoint.mjs";
import {
  collectBufferedFindings,
  emitSimplifyProposals,
  openSimplifyPullRequest,
} from "./automation-simplify-proposals.mjs";

export {
  collectBufferedFindings,
  emitSimplifyProposals,
  extractFirstJsonFromZip,
  openSimplifyPullRequest,
  readLatestSimplifyCheckpoint,
  SIMPLIFY_CHECKPOINT_ARTIFACT_NAME,
};

const SHA_PATTERN = /^[0-9a-f]{40}$/u;
const COMMIT_FILES_PER_PAGE = 100;
const COMMIT_FILES_MAX_PAGES = 3;

const READY_ISSUES_QUERY =
  "query($owner: String!, $repo: String!, $cursor: String) { repository(owner: $owner, name: $repo) { issues(states: OPEN, first: 100, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { number issueFieldValues(first: 20) { nodes { ... on IssueFieldSingleSelectValue { name field { ... on IssueFieldSingleSelect { name } } } } } } } } }";

function writeJson(file, value, indent) {
  fs.writeFileSync(file, JSON.stringify(value, null, indent), "utf8");
}

function pickNewerIso(firstIso, secondIso) {
  const firstMs = firstIso ? Date.parse(firstIso) : Number.NaN;
  const secondMs = secondIso ? Date.parse(secondIso) : Number.NaN;
  if (
    Number.isFinite(secondMs) &&
    (!Number.isFinite(firstMs) || secondMs > firstMs)
  ) {
    return secondIso;
  }
  return firstIso;
}

export async function preflightSimplifyEnablement({
  github,
  context,
  core,
  env = process.env,
}) {
  const candidates = env.CONFIG_PATH
    ? [env.CONFIG_PATH.replace(/^\.\//u, "")]
    : ["automation.json", ".github/automation.json", ".factory.json"];
  const ref = env.BASE_BRANCH || "main";
  let enabled = "false";
  for (const configPath of candidates) {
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
          parsed?.stages?.simplify?.enabled ??
          parsed?.stages?.sweep?.enabled ??
          parsed?.routing?.stages?.sweep?.enabled ??
          false;
        enabled = resolvedEnabled === true ? "true" : "false";
        break;
      }
    } catch (err) {
      if (err?.status !== 404 && err?.response?.status !== 404) {
        enabled = "true";
        break;
      }
    }
  }
  core.setOutput("enabled", enabled);
}

export async function measureSimplifyWindow({
  github,
  context,
  core,
  env = process.env,
  now = () => Date.now(),
}) {
  const baseBranch = env.BASE_BRANCH || "main";
  const commits = await github.rest.repos.listCommits({
    ...context.repo,
    sha: baseBranch,
    per_page: 50,
  });
  const headSha = String(commits.data[0]?.sha || "")
    .trim()
    .toLowerCase();
  const windowCommits = [];
  let lastTimestampIso = "";
  for (const item of commits.data) {
    const title = (item.commit?.message || "").split("\n")[0] || "";
    if (/^chore\((?:simplify|sweep)\):/u.test(title)) {
      lastTimestampIso =
        item.commit?.committer?.date || item.commit?.author?.date || "";
      break;
    }
    windowCommits.push({ sha: item.sha, title });
  }
  const checkpoint = await readLatestSimplifyCheckpoint({
    github,
    context,
    core,
    baseBranch,
    now,
  });
  if (checkpoint && checkpoint.status === "clean") {
    const idx = commits.data.findIndex(
      (item) =>
        String(item.sha || "")
          .trim()
          .toLowerCase() === checkpoint.headSha,
    );
    if (idx >= 0 && idx < windowCommits.length) {
      windowCommits.length = idx;
    }
    if (checkpoint.recordedAt) {
      lastTimestampIso = pickNewerIso(lastTimestampIso, checkpoint.recordedAt);
    }
  }
  const changedFiles = new Set();
  let changedFilesTruncated = false;
  for (const entry of windowCommits) {
    for (let page = 1; ; page += 1) {
      const detail = await github.rest.repos.getCommit({
        ...context.repo,
        ref: entry.sha,
        per_page: COMMIT_FILES_PER_PAGE,
        page,
      });
      const files = Array.isArray(detail.data?.files) ? detail.data.files : [];
      for (const file of files) {
        if (typeof file?.filename === "string" && file.filename !== "") {
          changedFiles.add(file.filename);
        }
      }
      if (files.length < COMMIT_FILES_PER_PAGE) break;
      if (page >= COMMIT_FILES_MAX_PAGES) {
        changedFilesTruncated = true;
        break;
      }
    }
  }
  let readyCount = 0;
  let cursor = null;
  for (let page = 0; page < 20; page += 1) {
    const data = await github.graphql(READY_ISSUES_QUERY, {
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
    head: `${context.repo.owner}:chore/simplify-batch`,
    per_page: 1,
  });
  const hasOpenSimplifyPr = openPrs.data.length > 0;
  core.setOutput("head-sha", headSha);
  core.setOutput("merges-since-simplify", String(windowCommits.length));
  core.setOutput("open-simplify-pr", String(hasOpenSimplifyPr));
  core.setOutput("last-simplify-timestamp", lastTimestampIso);
  core.setOutput(
    "context-artifact",
    `automation-simplify-context-${env.RUN_ATTEMPT}`,
  );
  writeJson(
    env.CONTEXT_FILE,
    {
      kind: "code-simplification",
      base_branch: env.BASE_BRANCH || "main",
      head_sha: headSha,
      merges_since_simplify: windowCommits.length,
      last_simplify_timestamp: lastTimestampIso,
      ...(checkpoint ? { last_checkpoint: checkpoint } : {}),
      commits: windowCommits,
      changed_files: [...changedFiles].sort(),
      changed_files_truncated: changedFilesTruncated,
    },
    2,
  );
  writeJson(env.CADENCE_FILE, {
    mergesSinceSimplify: windowCommits.length,
    lastSimplifyTimestampIso: lastTimestampIso,
    hasOpenSimplifyPr,
    headSha,
    lastCheckpoint: checkpoint,
  });
  writeJson(env.CONWIP_FILE, {
    enabled: env.CONWIP_ENABLED === "true",
    readyCount,
    lowWater: Number(env.LOW_WATER || 10),
    highWater: Number(env.HIGH_WATER || 25),
    bypassLabels: JSON.parse(env.BYPASS_LABELS || "[]"),
  });
}

export function stageSimplifyCheckpoint({
  core,
  env = process.env,
  now = () => new Date().toISOString(),
}) {
  const headSha = String(env.HEAD_SHA || "")
    .trim()
    .toLowerCase();
  if (
    env.RUN_SIMPLIFY !== "true" ||
    env.SIMPLIFY_RESULT === "skipped" ||
    !SHA_PATTERN.test(headSha) ||
    !env.CHECKPOINT_FILE
  ) {
    core.setOutput("checkpoint-path", "");
    core.setOutput("checkpoint-status", "");
    return null;
  }
  const failureClass = String(env.SIMPLIFY_FAILURE_CLASS || "")
    .trim()
    .toLowerCase();
  const simplifyPr = String(env.SIMPLIFY_PR || "").trim();
  const simplifyStatus = String(env.SIMPLIFY_STATUS || "")
    .trim()
    .toLowerCase();
  let status = "clean";
  if (simplifyPr !== "" || simplifyStatus === "changes-proposed") {
    status = "opened";
  } else if (failureClass === "max-turns") {
    status = "max-turns";
  } else if (
    env.SIMPLIFY_RESULT !== "success" ||
    env.SIMPLIFY_OUTCOME === "failure" ||
    env.PUSH_RESULT === "failure" ||
    env.PUBLISH_RESULT === "failure"
  ) {
    status = "failed";
  }
  const record = { headSha, status, recordedAt: now() };
  writeJson(env.CHECKPOINT_FILE, record, 2);
  core.setOutput("checkpoint-path", env.CHECKPOINT_FILE);
  core.setOutput("checkpoint-status", status);
  return record;
}

const JOB_RESULT_KEYS = Object.freeze({
  "select-simplify-window": "SELECT_RESULT",
  "simplify-batch": "SIMPLIFY_RESULT",
  "push-simplify": "PUSH_RESULT",
  "publish-simplify": "PUBLISH_RESULT",
  "promote-conwip": "PROMOTE_RESULT",
});

export function stageSimplifySummary({ env = process.env }) {
  const failedJobs = Object.entries(JOB_RESULT_KEYS)
    .filter(([, key]) => !["success", "skipped"].includes(env[key]))
    .map(([job]) => job);
  if (
    env.SIMPLIFY_OUTCOME === "failure" &&
    !failedJobs.includes("simplify-batch")
  ) {
    failedJobs.push("simplify-batch");
  }
  const enabled = env.ENABLED === "true";
  let status = "pass";
  if (failedJobs.length > 0) status = "fail";
  else if (!enabled) status = "skip";
  const kind = env.SIMPLIFY_KIND || "simplify";
  const merges = env.MERGES || "0";
  const threshold = env.THRESHOLD || "15";
  const failedNote =
    failedJobs.length > 0 ? `; failed: ${failedJobs.join(", ")}` : "";
  const payload = {
    stageId: `simplify-code (${kind})`,
    status,
    summary: `Merges since simplify: ${merges}/${threshold}${failedNote}`,
    metrics: {
      stageEnabled: enabled,
      mergesSinceSimplify: `${merges} (threshold ${threshold})`,
      batchSimplifyTriggered: `${env.SIMPLIFY_RAN || "false"} (status ${env.SIMPLIFY_STATUS || "skipped"}, PR ${env.SIMPLIFY_PR || "none"})`,
      conwipReplenishmentTriggered: `${env.REPLENISH_RAN || "false"} (target batch ${env.TARGET_BATCH || "0"})`,
      findingsBufferCandidates: Number(env.BUFFERED || 0),
    },
  };
  writeJson(env.SUMMARY_PAYLOAD, payload);
  return payload;
}
