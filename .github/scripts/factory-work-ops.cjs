"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const WORK_SLICE_MODULE_PATH = path.join(
  __dirname,
  "..",
  "..",
  "packages",
  "factory-core",
  "src",
  "slices",
  "work",
  "index.mjs",
);

const WORK_READY_ISSUES_QUERY =
  "query($owner: String!, $repo: String!, $cursor: String) { repository(owner: $owner, name: $repo) { issues(states: OPEN, first: 100, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { number labels(first: 25) { nodes { name } } issueFieldValues(first: 20) { nodes { ... on IssueFieldSingleSelectValue { name field { ... on IssueFieldSingleSelect { name } } } } } comments(last: 30) { nodes { body author { __typename login } } } } } } }";

const WORK_EXPLICIT_ISSUE_QUERY =
  "query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { issue(number: $number) { number labels(first: 25) { nodes { name } } issueFieldValues(first: 20) { nodes { ... on IssueFieldSingleSelectValue { name field { ... on IssueFieldSingleSelect { name } } } } } comments(last: 30) { nodes { body author { __typename login } } } } } }";

const WORK_ISSUE_COMMENTS_QUERY =
  "query($owner: String!, $repo: String!, $number: Int!, $cursor: String) { repository(owner: $owner, name: $repo) { issue(number: $number) { comments(last: 100, before: $cursor) { pageInfo { hasPreviousPage startCursor } nodes { databaseId author { __typename login } authorAssociation editor { __typename login } lastEditedAt createdAt body } } } } }";

const MAX_OPEN_PR_PAGES = 20;
const MAX_ISSUE_COMMENT_PAGES = 10;
const OPEN_PR_PAGE_SIZE = 100;
const VALID_PRIOS = new Set(["critical", "high", "medium", "low"]);
const CONTEXT_ARTIFACT_PATTERN =
  /^factory-work-context-([1-9][0-9]*)-([1-9][0-9]*)$/u;
const FAILURE_MARKER_PATTERN = /<!--\s*factory-work-failure\b([^>]*?)-->/giu;
const FAILURE_TOKEN_PATTERN = /\b([a-z][a-z0-9-]*)=([^\s]+)/giu;
const FAILURE_MAX_ATTEMPTS = 2;
const TRUSTED_FAILURE_MARKER_BOTS = new Set([
  "github-actions",
  "melodic-automation-lanes",
]);

async function withBoundedRetry(fn) {
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      const status = error.status;
      const headers = error.response?.headers || {};
      const rateLimited =
        status === 429 ||
        (status === 403 && headers["x-ratelimit-remaining"] === "0");
      const retryable = rateLimited || (status >= 500 && status <= 599);
      if (!retryable || attempt === 4) throw error;
      const retryAfter = Number(headers["retry-after"] || 0);
      const resetSec = Number(headers["x-ratelimit-reset"] || 0);
      const waitMs =
        retryAfter > 0
          ? retryAfter * 1000
          : resetSec > 0
            ? Math.max(1000, resetSec * 1000 - Date.now() + 1000)
            : 1000 * 2 ** (attempt - 1);
      if (waitMs > 60000) throw error;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
}

function readIssueField(item, fieldName) {
  return String(
    (item?.issueFieldValues?.nodes || []).find(
      (f) =>
        String(f?.field?.name || "")
          .trim()
          .toLowerCase() === fieldName,
    )?.name || "",
  )
    .trim()
    .toLowerCase();
}

function readIssuePriority(item, labels) {
  const labelVal = labels
    .find((l) => /^priority:\s*/iu.test(l))
    ?.replace(/^priority:\s*/iu, "")
    .trim()
    .toLowerCase();
  if (labelVal && VALID_PRIOS.has(labelVal)) return labelVal;
  const fieldVal = readIssueField(item, "priority");
  return VALID_PRIOS.has(fieldVal) ? fieldVal : "none";
}

function readIssueSize(item, labels) {
  const fieldVal = readIssueField(item, "size");
  if (fieldVal) return fieldVal;
  const labelVal = labels
    .find((l) => /^size:\s*/iu.test(l))
    ?.replace(/^size:\s*/iu, "")
    .trim()
    .toLowerCase();
  return labelVal || "";
}

function isTrustedFailureMarkerComment(node) {
  if (!node || typeof node !== "object") return false;
  const actor =
    node.author && typeof node.author === "object"
      ? { login: node.author.login, type: node.author.__typename }
      : node.user && typeof node.user === "object"
        ? { login: node.user.login, type: node.user.type }
        : null;
  if (actor?.type !== "Bot") return false;
  const baseLogin = String(actor.login || "")
    .trim()
    .replace(/\[bot\]$/iu, "")
    .toLowerCase();
  return TRUSTED_FAILURE_MARKER_BOTS.has(baseLogin);
}

function parseLatestFailureMarker(commentNodes) {
  const markers = [];
  for (const node of commentNodes || []) {
    if (!isTrustedFailureMarkerComment(node)) continue;
    const body = String(node.body || "");
    FAILURE_MARKER_PATTERN.lastIndex = 0;
    for (const match of body.matchAll(FAILURE_MARKER_PATTERN)) {
      const attrs = {};
      for (const token of (match[1] || "").matchAll(FAILURE_TOKEN_PATTERN)) {
        attrs[token[1].toLowerCase()] = token[2];
      }
      const attemptRaw = Number.parseInt(attrs.attempt || "", 10);
      markers.push({
        failureClass: String(attrs.class || "")
          .trim()
          .toLowerCase(),
        attempt:
          Number.isSafeInteger(attemptRaw) && attemptRaw > 0 ? attemptRaw : 0,
        nextAfter: String(attrs["next-after"] || "").trim(),
      });
    }
  }
  if (markers.length === 0) return null;

  let sawMaxTurns = false;
  let maxAttempt = 0;
  let latestNonRateLimit = null;
  let bestNextAfter = "";
  let bestNextAfterMs = Number.NEGATIVE_INFINITY;
  let bestNextAfterClass = "";

  for (let i = markers.length - 1; i >= 0; i -= 1) {
    const marker = markers[i];
    if (marker.failureClass === "max-turns") {
      sawMaxTurns = true;
    }
    if (marker.attempt > maxAttempt) {
      maxAttempt = marker.attempt;
    }
    if (!latestNonRateLimit && marker.failureClass !== "rate-limit") {
      latestNonRateLimit = marker;
    }
    if (marker.nextAfter) {
      const parsedMs = Date.parse(marker.nextAfter);
      if (Number.isFinite(parsedMs) && parsedMs > bestNextAfterMs) {
        bestNextAfterMs = parsedMs;
        bestNextAfter = marker.nextAfter;
        bestNextAfterClass = marker.failureClass;
      }
    }
  }

  const newest = markers[markers.length - 1];
  const failureClass = sawMaxTurns
    ? "max-turns"
    : maxAttempt >= FAILURE_MAX_ATTEMPTS
      ? latestNonRateLimit?.failureClass || newest.failureClass
      : bestNextAfterClass ||
        latestNonRateLimit?.failureClass ||
        newest.failureClass;

  return {
    failureClass,
    attempt: maxAttempt,
    nextAfter: bestNextAfter,
  };
}

function getCandidateSkipReason({ size, latestFailure, nowMs }) {
  if (size === "large") {
    return "Size is 'large' (excluded from automatic slot allocation; split into smaller work items)";
  }
  if (!latestFailure) return "";
  if (latestFailure.failureClass === "max-turns") {
    return "latest factory-work-failure marker has class=max-turns (exceeded maxTurns cap)";
  }
  if (latestFailure.attempt >= FAILURE_MAX_ATTEMPTS) {
    return `latest factory-work-failure marker reached attempt=${latestFailure.attempt} (circuit breaker open)`;
  }
  if (latestFailure.nextAfter) {
    const nextAfterMs = Date.parse(latestFailure.nextAfter);
    if (Number.isFinite(nextAfterMs) && nextAfterMs > nowMs) {
      return `in failure cooldown until ${latestFailure.nextAfter} (class=${latestFailure.failureClass || "unknown"})`;
    }
  }
  return "";
}

async function resolveActiveRunIssueNumber(
  github,
  repo,
  runId,
  core,
  runAttempt = 1,
) {
  if (typeof github?.rest?.actions?.listWorkflowRunArtifacts !== "function") {
    return -runId;
  }
  const parsedAttempt = Number.parseInt(String(runAttempt ?? ""), 10);
  const expectedAttempt =
    Number.isSafeInteger(parsedAttempt) && parsedAttempt > 0
      ? parsedAttempt
      : 1;
  try {
    const res = await withBoundedRetry(() =>
      github.rest.actions.listWorkflowRunArtifacts({
        ...repo,
        run_id: runId,
        per_page: 100,
      }),
    );
    const artifacts = res?.data?.artifacts || [];
    for (const artifact of artifacts) {
      const match = CONTEXT_ARTIFACT_PATTERN.exec(String(artifact?.name || ""));
      if (!match) continue;
      const issueNumber = Number.parseInt(match[1], 10);
      const artifactAttempt = Number.parseInt(match[2], 10);
      if (
        artifactAttempt === expectedAttempt &&
        Number.isSafeInteger(issueNumber) &&
        issueNumber > 0
      ) {
        return issueNumber;
      }
    }
  } catch (error) {
    core?.info?.(
      `Could not list artifacts for active run ${runId}; falling back to synthetic reservation: ${error?.message || error}`,
    );
  }
  return -runId;
}

async function listAllOpenPullRequests(github, repo) {
  const openPullRequests = [];
  for (let page = 1; page <= MAX_OPEN_PR_PAGES; page += 1) {
    const prs = await withBoundedRetry(() =>
      github.rest.pulls.list({
        ...repo,
        state: "open",
        per_page: OPEN_PR_PAGE_SIZE,
        page,
      }),
    );
    const batch = prs?.data || [];
    for (const pr of batch) {
      openPullRequests.push({
        number: pr.number,
        body: pr.body || "",
        headRef: pr.head?.ref || "",
        authorLogin: pr.user?.login || "",
        authorType: pr.user?.type || "",
        isDraft: Boolean(pr.draft),
      });
    }
    if (batch.length < OPEN_PR_PAGE_SIZE) break;
  }
  return openPullRequests;
}

async function fetchCandidateQueue({
  github,
  context,
  core,
  env = process.env,
  now = () => Date.now(),
}) {
  const nowMs = now();
  const explicitRaw = (env.EXPLICIT_ISSUE || "").trim();
  if (explicitRaw !== "" && !/^[1-9][0-9]*$/u.test(explicitRaw)) {
    throw new Error("issue-number must be a positive integer.");
  }
  const openPullRequests = await listAllOpenPullRequests(github, context.repo);
  const activeWork = [];
  try {
    const currentRun = await withBoundedRetry(() =>
      github.rest.actions.getWorkflowRun({
        ...context.repo,
        run_id: context.runId,
      }),
    );
    const workflowId = currentRun.data?.workflow_id;
    if (workflowId) {
      const activeRuns = await withBoundedRetry(() =>
        github.rest.actions.listWorkflowRuns({
          ...context.repo,
          workflow_id: workflowId,
          status: "in_progress",
          per_page: 50,
        }),
      );
      for (const run of activeRuns.data.workflow_runs || []) {
        if (run.id !== context.runId && run.id < context.runId) {
          const issueNumber = await resolveActiveRunIssueNumber(
            github,
            context.repo,
            run.id,
            core,
            run.run_attempt,
          );
          activeWork.push({
            issueNumber,
            slotId: `slot-${activeWork.length + 1}`,
          });
        }
      }
    }
  } catch (error) {
    core.info(
      `Skipping active workflow-run CONWIP check: ${error.message || error}`,
    );
  }
  let candidates = [];
  const isManualDispatch =
    String(env.IS_MANUAL_DISPATCH || "")
      .trim()
      .toLowerCase() === "true";
  if (explicitRaw !== "") {
    const explicitNumber = Number(explicitRaw);
    if (isManualDispatch) {
      const issue = (
        await withBoundedRetry(() =>
          github.rest.issues.get({
            ...context.repo,
            issue_number: explicitNumber,
          }),
        )
      ).data;
      const labels = (issue.labels || []).map((l) =>
        typeof l === "string" ? l : l.name || "",
      );
      candidates = [
        {
          number: issue.number,
          priority: "critical",
          labels,
          blockedByCount: 0,
        },
      ];
    } else {
      let gqlIssue = null;
      if (typeof github.graphql === "function") {
        const data = await withBoundedRetry(() =>
          github.graphql(WORK_EXPLICIT_ISSUE_QUERY, {
            owner: context.repo.owner,
            repo: context.repo.repo,
            number: explicitNumber,
          }),
        );
        gqlIssue = data?.repository?.issue || null;
      }
      let issueNumber = explicitNumber;
      let labels = [];
      let size = "";
      let latestFailure = null;
      if (gqlIssue) {
        issueNumber = gqlIssue.number ?? explicitNumber;
        labels = (gqlIssue.labels?.nodes || [])
          .map((l) => l?.name || "")
          .filter(Boolean);
        size = readIssueSize(gqlIssue, labels);
        latestFailure = parseLatestFailureMarker(gqlIssue.comments?.nodes);
      } else {
        const issue = (
          await withBoundedRetry(() =>
            github.rest.issues.get({
              ...context.repo,
              issue_number: explicitNumber,
            }),
          )
        ).data;
        issueNumber = issue.number ?? explicitNumber;
        labels = (issue.labels || [])
          .map((l) => (typeof l === "string" ? l : l.name || ""))
          .filter(Boolean);
        size = readIssueSize(issue, labels);
        if (typeof github.rest?.issues?.listComments === "function") {
          const commentsRes = await withBoundedRetry(() =>
            github.rest.issues.listComments({
              ...context.repo,
              issue_number: explicitNumber,
              per_page: 30,
            }),
          );
          latestFailure = parseLatestFailureMarker(commentsRes?.data || []);
        }
      }
      const skipReason = getCandidateSkipReason({
        size,
        latestFailure,
        nowMs,
      });
      if (skipReason) {
        core?.info?.(`Skipping explicit issue #${issueNumber}: ${skipReason}.`);
      } else {
        candidates = [
          {
            number: issueNumber,
            priority: "critical",
            labels,
            blockedByCount: 0,
            ...(size ? { size } : {}),
            ...(latestFailure ? { latestFailure } : {}),
          },
        ];
      }
    }
  } else {
    const issues = [];
    let cursor = null;
    for (let page = 0; page < 20; page += 1) {
      const data = await withBoundedRetry(() =>
        github.graphql(WORK_READY_ISSUES_QUERY, {
          owner: context.repo.owner,
          repo: context.repo.repo,
          cursor,
        }),
      );
      const conn = data?.repository?.issues;
      issues.push(...(conn?.nodes || []));
      if (!conn?.pageInfo?.hasNextPage || !conn?.pageInfo?.endCursor) break;
      cursor = conn.pageInfo.endCursor;
    }
    candidates = [];
    for (const item of issues) {
      if (!item || readIssueField(item, "work status") !== "agent-ready") {
        continue;
      }
      const labels = (item.labels?.nodes || [])
        .map((l) => l?.name || "")
        .filter(Boolean);
      const size = readIssueSize(item, labels);
      const latestFailure = parseLatestFailureMarker(item.comments?.nodes);
      const skipReason = getCandidateSkipReason({ size, latestFailure, nowMs });
      if (skipReason) {
        core?.info?.(`Skipping issue #${item.number}: ${skipReason}.`);
        continue;
      }
      candidates.push({
        number: item.number,
        priority: readIssuePriority(item, labels),
        labels,
        blockedByCount: 0,
        ...(size ? { size } : {}),
        ...(latestFailure ? { latestFailure } : {}),
      });
    }
  }
  const payload = {
    candidates,
    activeWork,
    openPullRequests,
    nowIso: new Date(nowMs).toISOString(),
    maxConcurrent: Number(env.MAX_CONCURRENT || 4),
    conwip: {
      enabled: env.CONWIP_ENABLED === "true",
      lowWater: Number(env.LOW_WATER || 10),
      highWater: Number(env.HIGH_WATER || 25),
      bypassLabels: JSON.parse(env.BYPASS_LABELS || "[]"),
    },
  };
  fs.writeFileSync(env.PAYLOAD_FILE, JSON.stringify(payload), "utf8");
}

async function fetchOrgPrTemplate({
  github,
  context,
  core,
  env = process.env,
}) {
  let orgTemplate = null;
  for (const orgPath of [
    ".github/PULL_REQUEST_TEMPLATE.md",
    "PULL_REQUEST_TEMPLATE.md",
  ]) {
    try {
      const res = await github.rest.repos.getContent({
        owner: context.repo.owner,
        repo: ".github",
        path: orgPath,
      });
      if (
        res?.data &&
        !Array.isArray(res.data) &&
        typeof res.data.content === "string"
      ) {
        orgTemplate = Buffer.from(res.data.content, "base64").toString("utf8");
        break;
      }
    } catch (error) {
      if (error?.status !== 404) {
        core.info(
          `Org PR template lookup (${orgPath}) skipped: ${error?.message || error}`,
        );
      }
    }
  }
  fs.writeFileSync(
    env.TEMPLATE_PAYLOAD,
    JSON.stringify({ orgTemplate }),
    "utf8",
  );
}

async function fetchIssueComments(github, repo, issueNumber) {
  if (typeof github?.graphql === "function") {
    const pages = [];
    let cursor = null;
    for (let page = 0; page < MAX_ISSUE_COMMENT_PAGES; page += 1) {
      const data = await withBoundedRetry(() =>
        github.graphql(WORK_ISSUE_COMMENTS_QUERY, {
          owner: repo.owner,
          repo: repo.repo,
          number: issueNumber,
          cursor,
        }),
      );
      const conn = data?.repository?.issue?.comments;
      pages.push(conn?.nodes || []);
      if (!conn?.pageInfo?.hasPreviousPage || !conn?.pageInfo?.startCursor) {
        break;
      }
      cursor = conn.pageInfo.startCursor;
    }
    const ordered = [];
    for (let idx = pages.length - 1; idx >= 0; idx -= 1) {
      ordered.push(...pages[idx]);
    }
    return ordered;
  }
  if (typeof github?.rest?.issues?.listComments !== "function") {
    return [];
  }
  if (typeof github.paginate === "function") {
    return (
      (await withBoundedRetry(() =>
        github.paginate(github.rest.issues.listComments, {
          ...repo,
          issue_number: issueNumber,
          per_page: 100,
        }),
      )) || []
    );
  }
  const res = await withBoundedRetry(() =>
    github.rest.issues.listComments({
      ...repo,
      issue_number: issueNumber,
      per_page: 100,
    }),
  );
  return Array.isArray(res) ? res : res?.data || [];
}

async function stageWorkContext({ github, context, core, env = process.env }) {
  const issueNumber = Number(env.SELECTED_ISSUE);
  const [issueRes, rawComments, workSlice] = await Promise.all([
    withBoundedRetry(() =>
      github.rest.issues.get({ ...context.repo, issue_number: issueNumber }),
    ),
    fetchIssueComments(github, context.repo, issueNumber),
    import(pathToFileURL(WORK_SLICE_MODULE_PATH).href),
  ]);
  const issue = issueRes.data;
  const selectedComments = workSlice.selectTrustedWorkComments(rawComments);
  let requiredSections = ["Summary", "Fix", "Verification", "Related"];
  try {
    const parsed = JSON.parse(env.REQUIRED_SECTIONS || "[]");
    if (Array.isArray(parsed) && parsed.length > 0) requiredSections = parsed;
  } catch {}
  const payload = {
    kind: "work-resolve",
    issue_number: issueNumber,
    slot_id: env.SLOT_ID,
    pre_push_simplify: env.PRE_PUSH_SIMPLIFY === "true",
    existing_fix_pivot: env.EXISTING_FIX_PIVOT === "true",
    existing_fix_mode: env.EXISTING_FIX_MODE || "author-fix",
    existing_fix_evidence: (env.EXISTING_FIX_EVIDENCE || "")
      .split(",")
      .filter(Boolean),
    title: issue.title || "",
    body: issue.body || "",
    labels: (issue.labels || [])
      .map((l) => (typeof l === "string" ? l : l.name || ""))
      .filter(Boolean),
    comments: selectedComments.comments,
    comments_omitted: selectedComments.omittedCount,
    pr_template: env.PR_TEMPLATE || "",
    required_sections: requiredSections,
  };
  fs.mkdirSync(env.CONTEXT_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(env.CONTEXT_DIR, "context.json"),
    JSON.stringify(payload, null, 2),
    "utf8",
  );
  core.setOutput(
    "artifact-name",
    `factory-work-context-${issueNumber}-${env.RUN_ATTEMPT}`,
  );
}

module.exports = {
  WORK_EXPLICIT_ISSUE_QUERY,
  WORK_ISSUE_COMMENTS_QUERY,
  WORK_READY_ISSUES_QUERY,
  fetchCandidateQueue,
  fetchOrgPrTemplate,
  getCandidateSkipReason,
  listAllOpenPullRequests,
  parseLatestFailureMarker,
  resolveActiveRunIssueNumber,
  stageWorkContext,
  withBoundedRetry,
};
