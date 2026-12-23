import fs from "node:fs";
import process from "node:process";
import { readTrustedList } from "../actions/check-trusted-trigger/trusted-actors.mjs";
import { readIssueHold } from "./automation-issue-hold.mjs";
import { isTrustedAuthor } from "./automation-work-comments.mjs";
import {
  getCandidateSkipReason,
  parseLatestFailureMarker,
  readIssueField,
  readIssuePriority,
  readIssueSize,
  UNREAD_COMMENTS,
} from "./automation-work-markers.mjs";

export { getCandidateSkipReason, parseLatestFailureMarker };

export const WORK_READY_ISSUES_QUERY =
  "query($owner: String!, $repo: String!, $cursor: String) { repository(owner: $owner, name: $repo) { issues(states: OPEN, first: 100, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { number body author { __typename login ... on User { databaseId } ... on Bot { databaseId } } authorAssociation blockedBy(first: 20) { nodes { number state } } labels(first: 25) { nodes { name } } issueFieldValues(first: 20) { nodes { ... on IssueFieldSingleSelectValue { name field { ... on IssueFieldSingleSelect { name } } } } } comments(last: 30) { totalCount nodes { body author { __typename login } } } } } } }";

export const WORK_EXPLICIT_ISSUE_QUERY =
  "query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { issue(number: $number) { number body author { __typename login ... on User { databaseId } ... on Bot { databaseId } } authorAssociation blockedBy(first: 20) { nodes { number state } } labels(first: 25) { nodes { name } } issueFieldValues(first: 20) { nodes { ... on IssueFieldSingleSelectValue { name field { ... on IssueFieldSingleSelect { name } } } } } comments(last: 30) { totalCount nodes { body author { __typename login } } } } } }";

export const WORK_ISSUE_COMMENTS_QUERY =
  "query($owner: String!, $repo: String!, $number: Int!, $cursor: String) { repository(owner: $owner, name: $repo) { issue(number: $number) { comments(last: 100, before: $cursor) { pageInfo { hasPreviousPage startCursor } nodes { databaseId author { __typename login ... on User { databaseId } ... on Bot { databaseId } } authorAssociation editor { __typename login } lastEditedAt createdAt body bodyText } } } } }";

const MAX_ISSUE_COMMENT_PAGES = 10;

const MAX_OPEN_PR_PAGES = 20;
const OPEN_PR_PAGE_SIZE = 100;
const CONTEXT_ARTIFACT_PATTERN =
  /^automation-work-context-([1-9][0-9]*)-([1-9][0-9]*)$/u;

export async function withBoundedRetry(fn) {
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

export async function resolveActiveRunIssueNumber(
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

export async function isPrivateRepoWithoutReadToken({
  github,
  context,
  env = process.env,
}) {
  if (env.HAS_READ_TOKEN !== "false") {
    return false;
  }
  if (typeof github?.rest?.repos?.get !== "function") {
    return false;
  }
  try {
    const res = await withBoundedRetry(() =>
      github.rest.repos.get({ ...context.repo }),
    );
    return res?.data?.private === true;
  } catch {
    return false;
  }
}

/** An outsider's fork can hold neither an issue nor a slot. `repo` is null for a deleted fork. */
const isOutsidersFork = (
  { head, user, author_association },
  repo,
  trustedList,
) =>
  head?.repo?.full_name?.toLowerCase() !==
    `${repo.owner}/${repo.repo}`.toLowerCase() &&
  !isTrustedAuthor(user, author_association, trustedList);

export async function listAllOpenPullRequests(github, repo, trustedList) {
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
      if (isOutsidersFork(pr, repo, trustedList)) continue;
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

export async function fetchIssueComments(github, repo, issueNumber) {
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

/**
 * The state of an issue's failure records. `comments` holds the newest ones;
 * the rest are read too when there are more.
 */
export async function readLatestFailure(github, repo, number, comments) {
  const total = comments?.totalCount ?? 0;
  if (total <= (comments?.nodes ?? []).length) {
    return parseLatestFailureMarker(comments?.nodes);
  }
  const all = await fetchIssueComments(github, repo, number).catch(() => []);
  return all.length < total ? UNREAD_COMMENTS : parseLatestFailureMarker(all);
}

export async function fetchExplicitIssueNode(github, repo, issueNumber) {
  if (typeof github?.graphql !== "function") {
    return null;
  }
  const data = await withBoundedRetry(() =>
    github.graphql(WORK_EXPLICIT_ISSUE_QUERY, {
      owner: repo.owner,
      repo: repo.repo,
      number: issueNumber,
    }),
  );
  return data?.repository?.issue || null;
}

export async function fetchReadyOpenIssueNodes(github, repo) {
  const issues = [];
  let cursor = null;
  for (let page = 0; page < 20; page += 1) {
    const data = await withBoundedRetry(() =>
      github.graphql(WORK_READY_ISSUES_QUERY, {
        owner: repo.owner,
        repo: repo.repo,
        cursor,
      }),
    );
    const conn = data?.repository?.issues;
    issues.push(...(conn?.nodes || []));
    if (!conn?.pageInfo?.hasNextPage || !conn?.pageInfo?.endCursor) break;
    cursor = conn.pageInfo.endCursor;
  }
  return issues;
}

/** Logs and returns whether an issue waits for a person. */
export async function isIssueHeld({ github, repo, core, item, trustedList }) {
  const { reason } = await withBoundedRetry(() =>
    readIssueHold({
      github,
      repo,
      number: item.number,
      author: item.author ?? item.user,
      association: item.authorAssociation ?? item.author_association,
      trustedList,
    }),
  ).catch((error) => ({
    reason: `its changes could not be read (${error.message})`,
  }));
  if (reason) {
    core?.warning?.(
      `Work item #${item.number} is held for a person: ${reason}.`,
    );
  }
  return reason !== "";
}

async function resolveExplicitCandidate({
  github,
  repo,
  explicitNumber,
  isManualDispatch,
  core,
  nowMs,
  trustedList,
}) {
  if (isManualDispatch) {
    const issue = (
      await withBoundedRetry(() =>
        github.rest.issues.get({ ...repo, issue_number: explicitNumber }),
      )
    ).data;
    const labels = (issue.labels || []).map((l) =>
      typeof l === "string" ? l : l.name || "",
    );
    const state =
      String(issue.state || "open")
        .trim()
        .toLowerCase() === "closed"
        ? "closed"
        : "open";
    return [
      {
        number: issue.number,
        state,
        priority: "critical",
        labels,
        blockedByCount: 0,
        ready: true,
        explicitManualDispatch: true,
      },
    ];
  }
  const gqlIssue = await fetchExplicitIssueNode(github, repo, explicitNumber);
  let issueNumber = explicitNumber;
  let state = "open";
  let workStatus = "";
  let labels = [];
  let size = "";
  let latestFailure = null;
  let item = gqlIssue;
  if (gqlIssue) {
    issueNumber = gqlIssue.number ?? explicitNumber;
    workStatus = readIssueField(gqlIssue, "work status");
    labels = (gqlIssue.labels?.nodes || [])
      .map((l) => l?.name || "")
      .filter(Boolean);
    size = readIssueSize(gqlIssue, labels);
    latestFailure = await readLatestFailure(
      github,
      repo,
      explicitNumber,
      gqlIssue.comments,
    );
  } else {
    const issue = (
      await withBoundedRetry(() =>
        github.rest.issues.get({ ...repo, issue_number: explicitNumber }),
      )
    ).data;
    item = issue;
    issueNumber = issue.number ?? explicitNumber;
    state =
      String(issue.state || "open")
        .trim()
        .toLowerCase() === "closed"
        ? "closed"
        : "open";
    labels = (issue.labels || [])
      .map((l) => (typeof l === "string" ? l : l.name || ""))
      .filter(Boolean);
    size = readIssueSize(issue, labels);
    if (typeof github.rest?.issues?.listComments === "function") {
      latestFailure = parseLatestFailureMarker(
        await fetchIssueComments(
          { rest: github.rest, paginate: github.paginate },
          repo,
          explicitNumber,
        ),
      );
    }
  }
  const skipReason = getCandidateSkipReason({ size, latestFailure, nowMs });
  if (skipReason) {
    core?.info?.(`Skipping explicit work item #${issueNumber}: ${skipReason}.`);
    return [];
  }
  if (
    await isIssueHeld({
      github,
      repo,
      core,
      item: { ...item, number: issueNumber },
      trustedList,
    })
  ) {
    return [];
  }
  return [
    {
      number: issueNumber,
      state,
      priority: "critical",
      labels,
      blockedByCount: 0,
      ready: true,
      ...(workStatus ? { workStatus } : {}),
      ...(size ? { size } : {}),
      ...(latestFailure ? { latestFailure } : {}),
    },
  ];
}

export async function fetchCandidateQueue({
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
  const trustedList = readTrustedList(env, (message) => core.warning(message));
  const openPullRequests = await listAllOpenPullRequests(
    github,
    context.repo,
    trustedList,
  );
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
    candidates = await resolveExplicitCandidate({
      github,
      repo: context.repo,
      explicitNumber: Number(explicitRaw),
      isManualDispatch,
      core,
      nowMs,
      trustedList,
    });
  } else {
    const issues = await fetchReadyOpenIssueNodes(github, context.repo);
    for (const item of issues) {
      const workStatus = readIssueField(item, "work status");
      if (!item || workStatus !== "agent-ready") {
        continue;
      }
      const labels = (item.labels?.nodes || [])
        .map((l) => l?.name || "")
        .filter(Boolean);
      const size = readIssueSize(item, labels);
      const latestFailure = await readLatestFailure(
        github,
        context.repo,
        item.number,
        item.comments,
      );
      const skipReason = getCandidateSkipReason({ size, latestFailure, nowMs });
      if (skipReason) {
        core?.info?.(`Skipping work item #${item.number}: ${skipReason}.`);
        continue;
      }
      if (
        await isIssueHeld({
          github,
          repo: context.repo,
          core,
          item,
          trustedList,
        })
      ) {
        continue;
      }
      candidates.push({
        number: item.number,
        state: "open",
        workStatus,
        ready: true,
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
  const payloadFile = env.PAYLOAD_FILE || env.ALLOCATION_PAYLOAD;
  if (!payloadFile) {
    throw new Error("PAYLOAD_FILE is required.");
  }
  fs.writeFileSync(payloadFile, JSON.stringify(payload), "utf8");
}
