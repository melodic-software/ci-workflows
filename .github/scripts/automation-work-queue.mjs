import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import {
  DEFAULT_WORK_STATUS_FIELD,
  evaluateWorkEligibility,
  extractBlockedByBodyRefs,
  hasBlockedLabel,
  resolveOpenSubIssuesCount,
} from "#automation-core/capabilities/work-admission";
import { DEFAULT_AUTOMATION_CONFIG } from "#automation-core/config";
import { asWorkItemId } from "#automation-core/types";

import { readTrustedList } from "../actions/check-trusted-trigger/trusted-actors.mjs";
import { readIssueHold } from "./automation-issue-hold.mjs";
import { isTrustedAuthor } from "./automation-work-comments.mjs";
import {
  getCandidateSkipReason,
  parseLatestFailureMarker,
  readIssueField,
  readIssuePriority,
  readIssueSize,
  readIssueState,
  readLabelNames,
  UNREAD_COMMENTS,
} from "./automation-work-markers.mjs";

export { getCandidateSkipReason, parseLatestFailureMarker };

export const WORK_READY_ISSUES_QUERY =
  "query($owner: String!, $repo: String!, $cursor: String) { repository(owner: $owner, name: $repo) { issues(states: OPEN, first: 100, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { number body author { __typename login ... on User { databaseId } ... on Bot { databaseId } } authorAssociation blockedBy(first: 20) { nodes { number state } } subIssuesSummary { total completed } parent { number title repository { nameWithOwner } } labels(first: 25) { nodes { name } } issueFieldValues(first: 20) { nodes { ... on IssueFieldSingleSelectValue { name field { ... on IssueFieldSingleSelect { name } } } } } comments(last: 30) { totalCount nodes { body author { __typename login } } } } } } }";

export const WORK_READY_ISSUES_FALLBACK_QUERY =
  "query($owner: String!, $repo: String!, $cursor: String) { repository(owner: $owner, name: $repo) { issues(states: OPEN, first: 100, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { number body author { __typename login ... on User { databaseId } ... on Bot { databaseId } } authorAssociation blockedBy(first: 20) { nodes { number state } } labels(first: 25) { nodes { name } } issueFieldValues(first: 20) { nodes { ... on IssueFieldSingleSelectValue { name field { ... on IssueFieldSingleSelect { name } } } } } comments(last: 30) { totalCount nodes { body author { __typename login } } } } } } }";

export const WORK_EXPLICIT_ISSUE_QUERY =
  "query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { issue(number: $number) { number body author { __typename login ... on User { databaseId } ... on Bot { databaseId } } authorAssociation blockedBy(first: 20) { nodes { number state } } subIssuesSummary { total completed } parent { number title repository { nameWithOwner } } labels(first: 25) { nodes { name } } issueFieldValues(first: 20) { nodes { ... on IssueFieldSingleSelectValue { name field { ... on IssueFieldSingleSelect { name } } } } } comments(last: 30) { totalCount nodes { body author { __typename login } } } } } }";

export const WORK_EXPLICIT_ISSUE_FALLBACK_QUERY =
  "query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { issue(number: $number) { number body author { __typename login ... on User { databaseId } ... on Bot { databaseId } } authorAssociation blockedBy(first: 20) { nodes { number state } } labels(first: 25) { nodes { name } } issueFieldValues(first: 20) { nodes { ... on IssueFieldSingleSelectValue { name field { ... on IssueFieldSingleSelect { name } } } } } comments(last: 30) { totalCount nodes { body author { __typename login } } } } } }";

export const WORK_ISSUE_COMMENTS_QUERY =
  "query($owner: String!, $repo: String!, $number: Int!, $cursor: String) { repository(owner: $owner, name: $repo) { issue(number: $number) { comments(last: 100, before: $cursor) { pageInfo { hasPreviousPage startCursor } nodes { databaseId author { __typename login ... on User { databaseId } ... on Bot { databaseId } } authorAssociation editor { __typename login } lastEditedAt createdAt body bodyText } } } } }";

const MAX_ISSUE_COMMENT_PAGES = 10;

const MAX_OPEN_PR_PAGES = 20;
const OPEN_PR_PAGE_SIZE = 100;
const CONTEXT_ARTIFACT_PATTERN = /^automation-work-context-([1-9][0-9]*)-([1-9][0-9]*)$/u;
const IMPLEMENTATION_WORKFLOW_PATTERN =
  /(?:^|\/)(?:on-)?(?:implement-work-item|work-implement)\.ya?ml$/iu;
const SUB_ISSUE_SCHEMA_ERROR_PATTERN = /\b(?:subIssuesSummary|parent)\b/iu;

const CONFIG_PROBE_CANDIDATES = Object.freeze(["automation.json", ".github/automation.json"]);
const MAX_ACTIVE_RUN_PAGES = 5;
const ACTIVE_RUN_PAGE_SIZE = 100;

function resolveAutomationConfigPath(env) {
  const explicitPath = String(env.AUTOMATION_CONFIG_PATH || "").trim();
  const workspace = String(env.GITHUB_WORKSPACE || "").trim();
  if (explicitPath === "" || explicitPath === "automation.json") {
    if (!workspace) return { explicitPath: "", filePath: "" };
    for (const candidate of CONFIG_PROBE_CANDIDATES) {
      const candidatePath = path.join(workspace, candidate);
      if (fs.existsSync(candidatePath)) {
        return { explicitPath: candidate, filePath: candidatePath };
      }
    }
    return { explicitPath: "", filePath: "" };
  }
  const filePath =
    path.isAbsolute(explicitPath) || !workspace
      ? explicitPath
      : path.resolve(workspace, explicitPath);
  return { explicitPath, filePath };
}

function readRawAutomationConfig(env = process.env, core) {
  const { explicitPath, filePath } = resolveAutomationConfigPath(env);
  if (!filePath) return null;
  const warn = (message) => {
    if (explicitPath) core?.warning?.(message);
  };
  if (!fs.existsSync(filePath)) {
    warn(
      `Configured AUTOMATION_CONFIG_PATH '${explicitPath}' not found at '${filePath}'; falling back to default queue policy.`,
    );
    return null;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed;
    }
    warn(
      `Configured AUTOMATION_CONFIG_PATH '${explicitPath}' is not a JSON object; falling back to default queue policy.`,
    );
  } catch (error) {
    warn(
      `Configured AUTOMATION_CONFIG_PATH '${explicitPath}' could not be parsed (${error?.message || error}); falling back to default queue policy.`,
    );
  }
  return null;
}

function parseOptionalInt(raw, min) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return undefined;
  const parsed = Number.parseInt(String(raw).trim(), 10);
  return Number.isInteger(parsed) && parsed >= min ? parsed : undefined;
}

function parseOptionalStringArray(raw) {
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item || "").trim()).filter(Boolean);
  }
  const text = String(raw || "").trim();
  if (!text) return undefined;
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) {
      return parsed.map((item) => String(item || "").trim()).filter(Boolean);
    }
  } catch {}
  return undefined;
}

function asPlainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function resolveStatusField(env, rawTracking) {
  const fromEnv = String(env.WORK_STATUS_FIELD || "").trim();
  if (fromEnv) return fromEnv;
  const fromConfig =
    typeof rawTracking.statusField === "string" ? rawTracking.statusField.trim() : "";
  return fromConfig || DEFAULT_WORK_STATUS_FIELD;
}

function resolveConwipEnabled(env, rawAdmission, defaultEnabled) {
  const rawEnv = String(env.CONWIP_ENABLED ?? "").trim();
  if (rawEnv !== "") return rawEnv.toLowerCase() === "true";
  return typeof rawAdmission.enabled === "boolean" ? rawAdmission.enabled : defaultEnabled;
}

export function loadQueuePolicyConfig(env = process.env, core) {
  const rawConfig = asPlainObject(readRawAutomationConfig(env, core));
  const defaults = DEFAULT_AUTOMATION_CONFIG.workAdmission;
  const rawAdmission = asPlainObject(rawConfig.workAdmission);
  const rawTracking = asPlainObject(rawConfig.workTracking);

  const statusField = resolveStatusField(env, rawTracking);
  const lowWater =
    parseOptionalInt(env.LOW_WATER, 0) ??
    parseOptionalInt(rawAdmission.lowWater, 0) ??
    defaults.lowWater;
  const highWater =
    parseOptionalInt(env.HIGH_WATER, 1) ??
    parseOptionalInt(rawAdmission.highWater, 1) ??
    defaults.highWater;
  const bypassTags = parseOptionalStringArray(env.BYPASS_TAGS ?? env.BYPASS_LABELS) ??
    parseOptionalStringArray(rawAdmission.bypassTags) ?? [...defaults.bypassTags];
  const enabled = resolveConwipEnabled(env, rawAdmission, defaults.enabled);
  const maxConcurrent = parseOptionalInt(env.MAX_CONCURRENT, 1) ?? highWater;

  return {
    statusField,
    maxConcurrent,
    workAdmission: {
      enabled,
      lowWater,
      highWater,
      bypassTags,
      scopeMemoryPaths: parseOptionalStringArray(rawAdmission.scopeMemoryPaths) ?? [
        ...defaults.scopeMemoryPaths,
      ],
    },
  };
}

function addGqlBlockedByNodes(gqlBlockedByNodes, ids, openIds, closedIds) {
  if (!Array.isArray(gqlBlockedByNodes)) return;
  for (const node of gqlBlockedByNodes) {
    const depNum = Number(node?.number);
    if (!Number.isSafeInteger(depNum) || depNum <= 0) continue;
    const id = String(depNum);
    ids.add(id);
    if (String(node?.state || "").toUpperCase() === "CLOSED") {
      closedIds.add(id);
    } else {
      openIds.add(id);
    }
  }
}

export function collectIssueDependencies(body, labels, gqlBlockedByNodes, openIssueNumbers) {
  const ids = new Set();
  const openIds = new Set();
  const closedIds = new Set();

  addGqlBlockedByNodes(gqlBlockedByNodes, ids, openIds, closedIds);
  for (const id of extractBlockedByBodyRefs(body)) {
    ids.add(id);
    if (!closedIds.has(id) && (openIssueNumbers === null || openIssueNumbers.has(id))) {
      openIds.add(id);
    }
  }

  return {
    blockedByIds: [...ids],
    blockedByCount: openIds.size > 0 ? openIds.size : hasBlockedLabel(labels) ? 1 : 0,
  };
}

export async function resolveExplicitOpenIssueNumbers({
  github,
  repo,
  candidateNumbers,
  gqlBlockedByNodes,
}) {
  const known = new Set();
  const closed = new Set();
  for (const node of Array.isArray(gqlBlockedByNodes) ? gqlBlockedByNodes : []) {
    const id = String(node?.number);
    known.add(id);
    if (String(node?.state || "").toUpperCase() === "CLOSED") closed.add(id);
  }
  const missing = candidateNumbers.filter((id) => !known.has(id)).slice(0, 10);
  for (const depId of missing) {
    try {
      const { data } = await withBoundedRetry(() =>
        github.rest.issues.get({ ...repo, issue_number: Number(depId) }),
      );
      if (Number(data.number) === Number(depId) && readIssueState(data) === "closed") {
        closed.add(depId);
      }
    } catch {}
  }
  return new Set(candidateNumbers.filter((id) => !closed.has(id)));
}

export function readOpenSubIssuesCount(item) {
  return resolveOpenSubIssuesCount({
    openSubIssuesCount: item?.openSubIssuesCount,
    subIssuesSummary: item?.subIssuesSummary,
  });
}

export function readParentIssue(item) {
  const parent = item?.parent;
  const number = Number(parent?.number);
  if (!Number.isSafeInteger(number) || number <= 0) return null;
  const repository = String(parent?.repository?.nameWithOwner || "").trim();
  return {
    number,
    title: String(parent?.title || "").trim(),
    ...(repository ? { repository } : {}),
    ...(typeof parent?.body === "string" ? { body: parent.body } : {}),
  };
}

export async function withBoundedRetry(fn) {
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      const status = error.status;
      const headers = error.response?.headers || {};
      const rateLimited =
        status === 429 || (status === 403 && headers["x-ratelimit-remaining"] === "0");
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

export async function resolveActiveRunIssueNumber(github, repo, runId, core, runAttempt = 1) {
  if (typeof github?.rest?.actions?.listWorkflowRunArtifacts !== "function") {
    return -runId;
  }
  const parsedAttempt = Number.parseInt(String(runAttempt ?? ""), 10);
  const expectedAttempt =
    Number.isSafeInteger(parsedAttempt) && parsedAttempt > 0 ? parsedAttempt : 1;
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

function isImplementationWorkflowRun(run) {
  const workflowPath = String(run?.path || "").trim();
  const workflowName = String(run?.name || "").trim();
  return (
    IMPLEMENTATION_WORKFLOW_PATTERN.test(workflowPath) ||
    /\bimplement(?:ing)?\s+work\s+item\b/iu.test(workflowName)
  );
}

async function readCurrentWorkflowId(github, context) {
  if (typeof github.rest?.actions?.getWorkflowRun !== "function" || !context.runId) {
    return null;
  }
  const currentRun = await withBoundedRetry(() =>
    github.rest.actions.getWorkflowRun({
      ...context.repo,
      run_id: context.runId,
    }),
  );
  return currentRun.data?.workflow_id ?? null;
}

function shouldCountActiveRun(run, currentWorkflowId, currentRunId) {
  if (!run || run.id === currentRunId) return false;
  if (currentWorkflowId !== null && run.workflow_id === currentWorkflowId) {
    return run.id < currentRunId;
  }
  return isImplementationWorkflowRun(run);
}

async function collectPaginatedRuns({ listPage, filterRun, runsById }) {
  let hitCap = false;
  for (let page = 1; page <= MAX_ACTIVE_RUN_PAGES; page += 1) {
    const response = await withBoundedRetry(() => listPage(page));
    const runs = response.data?.workflow_runs || [];
    for (const run of runs) {
      if (filterRun(run)) runsById.set(run.id, run);
    }
    if (runs.length < ACTIVE_RUN_PAGE_SIZE) {
      return false;
    }
    hitCap = page === MAX_ACTIVE_RUN_PAGES;
  }
  return hitCap;
}

async function fetchActiveWorkflowRuns(github, context, currentWorkflowId) {
  const runsById = new Map();
  const hasRepoList = typeof github.rest?.actions?.listWorkflowRunsForRepo === "function";
  const hasWorkflowList =
    Boolean(currentWorkflowId) && typeof github.rest?.actions?.listWorkflowRuns === "function";
  if (hasRepoList) {
    const hitCap = await collectPaginatedRuns({
      listPage: (page) =>
        github.rest.actions.listWorkflowRunsForRepo({
          ...context.repo,
          status: "in_progress",
          per_page: ACTIVE_RUN_PAGE_SIZE,
          page,
        }),
      filterRun: (run) => shouldCountActiveRun(run, currentWorkflowId, context.runId),
      runsById,
    });
    if (!hitCap || !hasWorkflowList) return runsById;
  }
  if (!hasWorkflowList) return runsById;
  await collectPaginatedRuns({
    listPage: (page) =>
      github.rest.actions.listWorkflowRuns({
        ...context.repo,
        workflow_id: currentWorkflowId,
        status: "in_progress",
        per_page: ACTIVE_RUN_PAGE_SIZE,
        page,
      }),
    filterRun: (run) => Boolean(run && run.id < context.runId),
    runsById,
  });
  return runsById;
}

export async function listActiveWork({ github, context, core }) {
  const activeWork = [];
  try {
    const currentWorkflowId = await readCurrentWorkflowId(github, context);
    const runsById = await fetchActiveWorkflowRuns(github, context, currentWorkflowId);
    for (const run of runsById.values()) {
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
  } catch (error) {
    core?.info?.(`Skipping active workflow-run CONWIP check: ${error?.message || error}`);
  }
  return activeWork;
}

export async function isPrivateRepoWithoutReadToken({ github, context, env = process.env }) {
  if (env.HAS_READ_TOKEN !== "false") {
    return false;
  }
  if (typeof github?.rest?.repos?.get !== "function") {
    return false;
  }
  try {
    const res = await withBoundedRetry(() => github.rest.repos.get({ ...context.repo }));
    return res?.data?.private === true;
  } catch {
    return false;
  }
}

export const isOutsidersFork = ({ head, user, author_association }, repo, trustedList) =>
  head?.repo?.full_name?.toLowerCase() !== `${repo.owner}/${repo.repo}`.toLowerCase() &&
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
        title: pr.title || "",
        body: pr.body || "",
        headRef: pr.head?.ref || "",
        headRefName: pr.head?.ref || "",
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
  return fetchIssueCommentsByRest(github, repo, issueNumber);
}

export async function fetchIssueCommentsByRest(github, repo, issueNumber) {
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

export async function readLatestFailure(github, repo, number, comments) {
  const total = comments?.totalCount ?? 0;
  if (total <= (comments?.nodes ?? []).length) {
    return parseLatestFailureMarker(comments?.nodes);
  }
  const all = await fetchIssueComments(github, repo, number).catch(() => []);
  return all.length < total ? UNREAD_COMMENTS : parseLatestFailureMarker(all);
}

async function graphqlWithSubIssueFallback(github, primaryQuery, fallbackQuery, variables) {
  try {
    return await withBoundedRetry(() => github.graphql(primaryQuery, variables));
  } catch (error) {
    if (SUB_ISSUE_SCHEMA_ERROR_PATTERN.test(String(error?.message || ""))) {
      return await withBoundedRetry(() => github.graphql(fallbackQuery, variables));
    }
    throw error;
  }
}

export async function fetchExplicitIssueNode(github, repo, issueNumber) {
  if (typeof github?.graphql !== "function") {
    return null;
  }
  const data = await graphqlWithSubIssueFallback(
    github,
    WORK_EXPLICIT_ISSUE_QUERY,
    WORK_EXPLICIT_ISSUE_FALLBACK_QUERY,
    {
      owner: repo.owner,
      repo: repo.repo,
      number: issueNumber,
    },
  );
  return data?.repository?.issue || null;
}

export async function fetchReadyOpenIssueNodes(github, repo) {
  const issues = [];
  let cursor = null;
  for (let page = 0; page < 20; page += 1) {
    const data = await graphqlWithSubIssueFallback(
      github,
      WORK_READY_ISSUES_QUERY,
      WORK_READY_ISSUES_FALLBACK_QUERY,
      {
        owner: repo.owner,
        repo: repo.repo,
        cursor,
      },
    );
    const conn = data?.repository?.issues;
    issues.push(...(conn?.nodes || []));
    if (!conn?.pageInfo?.hasNextPage || !conn?.pageInfo?.endCursor) break;
    cursor = conn.pageInfo.endCursor;
  }
  return issues;
}

export async function isIssueHeld({
  github,
  repo,
  core,
  item,
  trustedList,
  statusField = DEFAULT_WORK_STATUS_FIELD,
}) {
  const { reason } = await withBoundedRetry(() =>
    readIssueHold({
      github,
      repo,
      number: item.number,
      author: item.author ?? item.user,
      association: item.authorAssociation ?? item.author_association,
      body: item.body,
      trustedList,
      statusField,
    }),
  ).catch((error) => ({
    reason: `its changes could not be read (${error.message})`,
  }));
  if (reason) {
    core?.warning?.(`Work item #${item.number} is held for a person: ${reason}.`);
  }
  return reason !== "";
}

function toEligibilityFailure(latestFailure) {
  if (!latestFailure) return null;
  if (latestFailure === UNREAD_COMMENTS) {
    return { failureClass: "unread-comments", attempt: 0, unreadComments: true };
  }
  return latestFailure;
}

async function resolveManualExplicitCandidate({ github, repo, explicitNumber, statusFieldLower }) {
  const issue = (
    await withBoundedRetry(() => github.rest.issues.get({ ...repo, issue_number: explicitNumber }))
  ).data;
  const labels = readLabelNames(issue.labels);
  const gqlIssue = await fetchExplicitIssueNode(github, repo, explicitNumber).catch(() => null);
  const workStatus = gqlIssue ? readIssueField(gqlIssue, statusFieldLower) : "";
  const gqlBlockedByNodes = gqlIssue?.blockedBy?.nodes || [];
  const openSubIssuesCount = gqlIssue ? readOpenSubIssuesCount(gqlIssue) : 0;
  const parent = gqlIssue ? readParentIssue(gqlIssue) : null;
  const rawDeps = collectIssueDependencies(issue.body, labels, gqlBlockedByNodes, null);
  const openDepNums = await resolveExplicitOpenIssueNumbers({
    github,
    repo,
    candidateNumbers: rawDeps.blockedByIds,
    gqlBlockedByNodes,
  });
  const deps = collectIssueDependencies(issue.body, labels, gqlBlockedByNodes, openDepNums);
  return [
    {
      number: issue.number,
      state: readIssueState(issue),
      priority: readIssuePriority(issue, labels),
      labels,
      ...(workStatus ? { workStatus } : {}),
      blockedByIds: deps.blockedByIds,
      blockedByCount: deps.blockedByCount,
      openSubIssuesCount,
      ...(parent ? { parent } : {}),
      ready: true,
      explicitManualDispatch: true,
    },
  ];
}

async function loadExplicitIssueRecord({ github, repo, explicitNumber, statusFieldLower }) {
  const gqlIssue = await fetchExplicitIssueNode(github, repo, explicitNumber);
  if (gqlIssue) {
    const labels = readLabelNames(gqlIssue.labels?.nodes);
    const size = readIssueSize(gqlIssue, labels);
    const latestFailure =
      size === "large"
        ? null
        : await readLatestFailure(github, repo, explicitNumber, gqlIssue.comments);
    return {
      item: gqlIssue,
      issueNumber: gqlIssue.number ?? explicitNumber,
      state: "open",
      body: gqlIssue.body || "",
      workStatus: readIssueField(gqlIssue, statusFieldLower),
      labels,
      size,
      priority: readIssuePriority(gqlIssue, labels),
      gqlBlockedByNodes: gqlIssue.blockedBy?.nodes || [],
      openSubIssuesCount: readOpenSubIssuesCount(gqlIssue),
      parent: readParentIssue(gqlIssue),
      latestFailure,
    };
  }
  const issue = (
    await withBoundedRetry(() => github.rest.issues.get({ ...repo, issue_number: explicitNumber }))
  ).data;
  const labels = readLabelNames(issue.labels);
  return {
    item: issue,
    issueNumber: issue.number ?? explicitNumber,
    state: readIssueState(issue),
    body: issue.body || "",
    workStatus: "",
    labels,
    size: readIssueSize(issue, labels),
    priority: readIssuePriority(issue, labels),
    gqlBlockedByNodes: [],
    openSubIssuesCount: 0,
    parent: null,
    latestFailure: parseLatestFailureMarker(
      await fetchIssueCommentsByRest(github, repo, explicitNumber),
    ),
  };
}

async function resolveExplicitCandidate({
  github,
  repo,
  explicitNumber,
  isManualDispatch,
  core,
  nowMs,
  trustedList,
  policyConfig,
}) {
  const statusField = policyConfig.statusField;
  const statusFieldLower = statusField.toLowerCase();
  if (isManualDispatch) {
    return resolveManualExplicitCandidate({ github, repo, explicitNumber, statusFieldLower });
  }

  const record = await loadExplicitIssueRecord({ github, repo, explicitNumber, statusFieldLower });
  const rawDeps = collectIssueDependencies(
    record.body,
    record.labels,
    record.gqlBlockedByNodes,
    null,
  );
  const openDepNums = await resolveExplicitOpenIssueNumbers({
    github,
    repo,
    candidateNumbers: rawDeps.blockedByIds,
    gqlBlockedByNodes: record.gqlBlockedByNodes,
  });
  const deps = collectIssueDependencies(
    record.body,
    record.labels,
    record.gqlBlockedByNodes,
    openDepNums,
  );
  const eligibility = evaluateWorkEligibility(
    {
      workItemId: asWorkItemId(String(record.issueNumber)),
      state: record.state,
      priority: record.priority,
      labels: record.labels,
      ...(record.workStatus ? { workStatus: record.workStatus } : {}),
      ...(record.size ? { size: record.size } : {}),
      blockedByIds: deps.blockedByIds.map((id) => asWorkItemId(id)),
      blockedByCount: deps.blockedByCount,
      openSubIssuesCount: record.openSubIssuesCount,
      latestFailure: toEligibilityFailure(record.latestFailure),
    },
    {
      policy: {
        ...policyConfig.workAdmission,
        enabled: true,
        statusField,
      },
      openIds: new Set([...openDepNums].map((id) => asWorkItemId(id))),
      nowMs,
    },
  );
  if (!eligibility.eligible) {
    core?.info?.(`Skipping explicit work item #${record.issueNumber}: ${eligibility.reason}.`);
    return [];
  }
  if (
    await isIssueHeld({
      github,
      repo,
      core,
      item: { ...record.item, number: record.issueNumber },
      trustedList,
      statusField,
    })
  ) {
    return [];
  }
  return [
    {
      number: record.issueNumber,
      state: record.state,
      priority: record.priority,
      labels: record.labels,
      blockedByIds: deps.blockedByIds,
      blockedByCount: deps.blockedByCount,
      openSubIssuesCount: record.openSubIssuesCount,
      ...(record.parent ? { parent: record.parent } : {}),
      ready: true,
      ...(record.workStatus ? { workStatus: record.workStatus } : {}),
      ...(record.size ? { size: record.size } : {}),
      ...(record.latestFailure ? { latestFailure: record.latestFailure } : {}),
    },
  ];
}

export function readExplicitIssue({ EXPLICIT_ISSUE: raw = "" }) {
  const named = raw.trim();
  if (raw !== "" && !/^[1-9][0-9]*$/u.test(named)) {
    throw new Error("issue-number / work-item-id must be a positive integer.");
  }
  return named;
}

export function buildOpenNumberSet(issues, openPullRequests = []) {
  const openNumbers = new Set(
    issues.filter((item) => item && item.number !== undefined).map((item) => String(item.number)),
  );
  for (const pr of openPullRequests) {
    if (pr && pr.number !== undefined) {
      openNumbers.add(String(pr.number));
    }
  }
  return openNumbers;
}

export async function fetchCandidateQueue({
  github,
  context,
  core,
  env = process.env,
  now = () => Date.now(),
}) {
  const nowMs = now();
  const explicitIssue = readExplicitIssue(env);
  const policyConfig = loadQueuePolicyConfig(env, core);
  const statusField = policyConfig.statusField;
  const statusFieldLower = statusField.toLowerCase();
  const trustedList = readTrustedList(env, (message) => core.warning(message));
  const openPullRequests = await listAllOpenPullRequests(github, context.repo, trustedList);
  const activeWork = await listActiveWork({ github, context, core });
  let candidates = [];
  const isManualDispatch =
    String(env.IS_MANUAL_DISPATCH || "")
      .trim()
      .toLowerCase() === "true";
  if (explicitIssue === "") {
    const issues = await fetchReadyOpenIssueNodes(github, context.repo);
    const openIssueNumbers = buildOpenNumberSet(issues, openPullRequests);
    const openIds = new Set([...openIssueNumbers].map((id) => asWorkItemId(id)));
    for (const item of issues) {
      if (!item) continue;
      const workStatus = readIssueField(item, statusFieldLower);
      if (workStatus !== "agent-ready") {
        continue;
      }
      const labels = readLabelNames(item.labels?.nodes);
      const size = readIssueSize(item, labels);
      const openSubIssuesCount = readOpenSubIssuesCount(item);
      const parent = readParentIssue(item);
      const deps = collectIssueDependencies(
        item.body,
        labels,
        item.blockedBy?.nodes,
        openIssueNumbers,
      );
      const latestFailure =
        size === "large" || openSubIssuesCount > 0 || deps.blockedByCount > 0
          ? null
          : await readLatestFailure(github, context.repo, item.number, item.comments);
      const eligibility = evaluateWorkEligibility(
        {
          workItemId: asWorkItemId(String(item.number)),
          state: "open",
          workStatus,
          priority: readIssuePriority(item, labels),
          labels,
          ...(size ? { size } : {}),
          blockedByIds: deps.blockedByIds.map((id) => asWorkItemId(id)),
          blockedByCount: deps.blockedByCount,
          openSubIssuesCount,
          latestFailure: toEligibilityFailure(latestFailure),
        },
        {
          policy: {
            ...policyConfig.workAdmission,
            enabled: true,
            statusField,
          },
          openIds,
          nowMs,
        },
      );
      if (!eligibility.eligible) {
        core?.info?.(`Skipping work item #${item.number}: ${eligibility.reason}.`);
        continue;
      }
      if (
        await isIssueHeld({
          github,
          repo: context.repo,
          core,
          item,
          trustedList,
          statusField,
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
        blockedByIds: deps.blockedByIds,
        blockedByCount: deps.blockedByCount,
        openSubIssuesCount,
        ...(parent ? { parent } : {}),
        ...(size ? { size } : {}),
        ...(latestFailure ? { latestFailure } : {}),
      });
    }
  } else {
    candidates = await resolveExplicitCandidate({
      github,
      repo: context.repo,
      explicitNumber: Number(explicitIssue),
      isManualDispatch,
      core,
      nowMs,
      trustedList,
      policyConfig,
    });
  }
  const payload = {
    candidates,
    activeWork,
    openPullRequests,
    nowIso: new Date(nowMs).toISOString(),
    statusField,
    maxConcurrent: policyConfig.maxConcurrent,
    conwip: {
      enabled: policyConfig.workAdmission.enabled,
      lowWater: policyConfig.workAdmission.lowWater,
      highWater: policyConfig.workAdmission.highWater,
      bypassTags: policyConfig.workAdmission.bypassTags,
      bypassLabels: policyConfig.workAdmission.bypassTags,
    },
  };
  if (!env.PAYLOAD_FILE) {
    throw new Error("PAYLOAD_FILE is required.");
  }
  fs.writeFileSync(env.PAYLOAD_FILE, JSON.stringify(payload), "utf8");
}
