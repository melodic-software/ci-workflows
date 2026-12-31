import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import {
  DEFAULT_WORK_STATUS_FIELD,
  resolveOccupiedState,
} from "#automation-core/capabilities/work-admission";
import { DEFAULT_AUTOMATION_CONFIG } from "#automation-core/config";
import { asWorkItemId } from "#automation-core/types";
import { RUN_IMPLEMENT_LABEL } from "#automation-core/work-tracking";

import { readTrustedList } from "../actions/check-trusted-trigger/trusted-actors.mjs";
import { readIssueHold } from "./automation-issue-hold.mjs";
import { isTrustedAuthor } from "./automation-work-comments.mjs";
import {
  collectIssueDependencies,
  judgeWorkItem,
  readOpenSubIssuesCount,
  readParentIssue,
  readQueuedItem,
  toCandidate,
  toWorkItemIds,
} from "./automation-work-eligibility.mjs";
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
import { reportSkippedOrder } from "./automation-work-stopped-orders.mjs";

export { getCandidateSkipReason, parseLatestFailureMarker };

export const WORK_READY_ISSUES_QUERY =
  "query($owner: String!, $repo: String!, $cursor: String) { repository(owner: $owner, name: $repo) { issues(states: OPEN, first: 100, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { number body author { __typename login ... on User { databaseId } ... on Bot { databaseId } } authorAssociation blockedBy(first: 20) { nodes { number state } } subIssuesSummary { total completed } parent { number title repository { nameWithOwner } } labels(first: 25) { nodes { name } } issueFieldValues(first: 20) { nodes { ... on IssueFieldSingleSelectValue { name field { ... on IssueFieldSingleSelect { name } } } } } comments(last: 30) { totalCount nodes { body createdAt author { __typename login } } } labelEvents: timelineItems(last: 50, itemTypes: [LABELED_EVENT]) { nodes { ... on LabeledEvent { createdAt label { name } } } } } } } }";

export const WORK_READY_ISSUES_FALLBACK_QUERY =
  "query($owner: String!, $repo: String!, $cursor: String) { repository(owner: $owner, name: $repo) { issues(states: OPEN, first: 100, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { number body author { __typename login ... on User { databaseId } ... on Bot { databaseId } } authorAssociation blockedBy(first: 20) { nodes { number state } } labels(first: 25) { nodes { name } } issueFieldValues(first: 20) { nodes { ... on IssueFieldSingleSelectValue { name field { ... on IssueFieldSingleSelect { name } } } } } comments(last: 30) { totalCount nodes { body createdAt author { __typename login } } } labelEvents: timelineItems(last: 50, itemTypes: [LABELED_EVENT]) { nodes { ... on LabeledEvent { createdAt label { name } } } } } } } }";

export const WORK_EXPLICIT_ISSUE_QUERY =
  "query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { issue(number: $number) { number state body author { __typename login ... on User { databaseId } ... on Bot { databaseId } } authorAssociation blockedBy(first: 20) { nodes { number state } } subIssuesSummary { total completed } parent { number title repository { nameWithOwner } } labels(first: 25) { nodes { name } } issueFieldValues(first: 20) { nodes { ... on IssueFieldSingleSelectValue { name field { ... on IssueFieldSingleSelect { name } } } } } comments(last: 30) { totalCount nodes { body createdAt author { __typename login } } } labelEvents: timelineItems(last: 50, itemTypes: [LABELED_EVENT]) { nodes { ... on LabeledEvent { createdAt label { name } } } } } } }";

export const WORK_EXPLICIT_ISSUE_FALLBACK_QUERY =
  "query($owner: String!, $repo: String!, $number: Int!) { repository(owner: $owner, name: $repo) { issue(number: $number) { number state body author { __typename login ... on User { databaseId } ... on Bot { databaseId } } authorAssociation blockedBy(first: 20) { nodes { number state } } labels(first: 25) { nodes { name } } issueFieldValues(first: 20) { nodes { ... on IssueFieldSingleSelectValue { name field { ... on IssueFieldSingleSelect { name } } } } } comments(last: 30) { totalCount nodes { body createdAt author { __typename login } } } labelEvents: timelineItems(last: 50, itemTypes: [LABELED_EVENT]) { nodes { ... on LabeledEvent { createdAt label { name } } } } } } }";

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

async function resolveExplicitOpenIssueNumbers({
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

function isRetryable({ status, response }) {
  const isRateLimited =
    status === 429 || (status === 403 && response?.headers?.["x-ratelimit-remaining"] === "0");
  return isRateLimited || (status >= 500 && status <= 599);
}

function readRetryDelayMs(headers, attempt) {
  const retryAfter = Number(headers["retry-after"] || 0);
  if (retryAfter > 0) return retryAfter * 1000;
  const resetSec = Number(headers["x-ratelimit-reset"] || 0);
  if (resetSec > 0) return Math.max(1000, resetSec * 1000 - Date.now() + 1000);
  return 1000 * 2 ** (attempt - 1);
}

export async function withBoundedRetry(fn) {
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      if (!isRetryable(error) || attempt === 4) throw error;
      const waitMs = readRetryDelayMs(error.response?.headers || {}, attempt);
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
      github.rest.actions.listWorkflowRunArtifacts({ ...repo, run_id: runId, per_page: 100 }),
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
    github.rest.actions.getWorkflowRun({ ...context.repo, run_id: context.runId }),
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
      activeWork.push({ issueNumber, slotId: `slot-${activeWork.length + 1}` });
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

const isOutsidersFork = ({ head, user, author_association }, repo, trustedList) =>
  head?.repo?.full_name?.toLowerCase() !== `${repo.owner}/${repo.repo}`.toLowerCase() &&
  !isTrustedAuthor(user, author_association, trustedList);

export async function listAllOpenPullRequests(github, repo, trustedList) {
  const openPullRequests = [];
  for (let page = 1; page <= MAX_OPEN_PR_PAGES; page += 1) {
    const prs = await withBoundedRetry(() =>
      github.rest.pulls.list({ ...repo, state: "open", per_page: OPEN_PR_PAGE_SIZE, page }),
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
    github.rest.issues.listComments({ ...repo, issue_number: issueNumber, per_page: 100 }),
  );
  return Array.isArray(res) ? res : res?.data || [];
}

export async function readLatestFailure(github, repo, number, issue) {
  const { comments } = issue;
  const total = comments?.totalCount ?? 0;
  if (total <= (comments?.nodes ?? []).length) {
    return parseLatestFailureMarker(comments?.nodes, issue);
  }
  const all = await fetchIssueComments(github, repo, number).catch(() => []);
  return all.length < total ? UNREAD_COMMENTS : parseLatestFailureMarker(all, issue);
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
    { owner: repo.owner, repo: repo.repo, number: issueNumber },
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
      { owner: repo.owner, repo: repo.repo, cursor },
    );
    const conn = data?.repository?.issues;
    issues.push(...(conn?.nodes || []));
    if (!conn?.pageInfo?.hasNextPage || !conn?.pageInfo?.endCursor) break;
    cursor = conn.pageInfo.endCursor;
  }
  return issues;
}

async function readHoldCode({
  github,
  repo,
  core,
  item,
  trustedList,
  statusField = DEFAULT_WORK_STATUS_FIELD,
}) {
  const { reason, current } = await withBoundedRetry(() =>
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
  ).catch((error) => ({ reason: `its changes could not be read (${error.message})` }));
  if (!reason) return "";
  core?.warning?.(`Work item #${item.number} is held for a person: ${reason}.`);
  return current ? "held-for-person" : "changes-unread";
}

export const isIssueHeld = async (options) => (await readHoldCode(options)) !== "";

async function skipOrder({ stoppedOrders, claimedIds, policyConfig, ...order }, issueNumber, code) {
  const { statusField } = policyConfig;
  const isClaimed = claimedIds.has(asWorkItemId(String(issueNumber)));
  if (!isClaimed && (await reportSkippedOrder({ ...order, issueNumber, code, statusField }))) {
    stoppedOrders.push(`#${issueNumber} (${code})`);
  }
  return [];
}

export async function loadExplicitIssue({ github, repo, number }) {
  const { data } = await withBoundedRetry(() =>
    github.rest.issues.get({ ...repo, issue_number: number }),
  );
  return data;
}

async function resolveExplicitDependencies({ github, repo, body, blockedBy }) {
  const { blockedByIds } = collectIssueDependencies(body, blockedBy, null);
  const openNumbers = await resolveExplicitOpenIssueNumbers({
    github,
    repo,
    candidateNumbers: blockedByIds,
    gqlBlockedByNodes: blockedBy,
  });
  return {
    deps: collectIssueDependencies(body, blockedBy, openNumbers),
    openIds: toWorkItemIds(openNumbers),
  };
}

export async function readExplicitItem({ github, repo, issue, node, statusField }) {
  const labels = readLabelNames(issue.labels);
  const { deps, openIds } = await resolveExplicitDependencies({
    github,
    repo,
    body: issue.body,
    blockedBy: node?.blockedBy?.nodes || [],
  });
  const item = {
    number: issue.number,
    state: readIssueState(issue),
    workStatus: node ? readIssueField(node, statusField.toLowerCase()) : "",
    labels,
    priority: readIssuePriority(issue, labels),
    deps,
    openSubIssuesCount: node ? readOpenSubIssuesCount(node) : 0,
    parent: node ? readParentIssue(node) : null,
  };
  return { item, openIds };
}

async function pickIfEligible({ item, issue, name, openIds, ...intake }) {
  const { github, repo, core, trustedList, policyConfig, nowMs } = intake;
  if (!item.labels.includes(RUN_IMPLEMENT_LABEL)) {
    core?.info?.(`Skipping ${name} #${item.number}: it has no ${RUN_IMPLEMENT_LABEL} label.`);
    return [];
  }
  const eligibility = judgeWorkItem(
    { ...item, dispatch: { ready: true } },
    { policyConfig, openIds, nowMs },
  );
  if (!eligibility.eligible) {
    core?.info?.(`Skipping ${name} #${item.number}: ${eligibility.reason}.`);
    return skipOrder(intake, item.number, eligibility.reasonCode);
  }
  const holdCode = await readHoldCode({
    github,
    repo,
    core,
    item: { ...issue, number: item.number },
    trustedList,
    statusField: policyConfig.statusField,
  });
  if (holdCode) return skipOrder(intake, item.number, holdCode);
  const { latestFailure } = item;
  return [{ ...toCandidate(item), ready: true, ...(latestFailure ? { latestFailure } : {}) }];
}

async function pickManualIssue({ github, repo, number, policyConfig }) {
  const issue = await loadExplicitIssue({ github, repo, number });
  const node = await fetchExplicitIssueNode(github, repo, number).catch(() => null);
  const { statusField } = policyConfig;
  const { item } = await readExplicitItem({ github, repo, issue, node, statusField });
  return [toCandidate({ ...item, dispatch: { ready: true, explicitManualDispatch: true } })];
}

async function pickExplicitIssue({ number, ...intake }) {
  const { github, repo, policyConfig } = intake;
  const { statusField } = policyConfig;
  const name = "explicit work item";
  const node = await fetchExplicitIssueNode(github, repo, number);
  if (node) {
    const queued = readQueuedItem(node, { statusField, openIssueNumbers: null });
    const latestFailure =
      queued.size === "large" ? null : await readLatestFailure(github, repo, number, node);
    const { deps, openIds } = await resolveExplicitDependencies({
      github,
      repo,
      body: node.body,
      blockedBy: node.blockedBy?.nodes || [],
    });
    const state = readIssueState(node);
    const item = { ...queued, state, number: node.number ?? number, deps, latestFailure };
    return pickIfEligible({ ...intake, item, issue: node, name, openIds });
  }
  const issue = await loadExplicitIssue({ github, repo, number });
  const latestFailure = parseLatestFailureMarker(
    await fetchIssueCommentsByRest(github, repo, number),
  );
  const { item, openIds } = await readExplicitItem({ github, repo, issue, node, statusField });
  const size = readIssueSize(issue, item.labels);
  return pickIfEligible({
    ...intake,
    item: { ...item, number: issue.number ?? number, size, latestFailure },
    issue,
    name,
    openIds,
  });
}

async function pickReadyIssues({ openPullRequests, ...intake }) {
  const { github, repo, policyConfig } = intake;
  const { statusField } = policyConfig;
  const issues = await fetchReadyOpenIssueNodes(github, repo);
  const openIssueNumbers = buildOpenNumberSet(issues, openPullRequests);
  const openIds = toWorkItemIds(openIssueNumbers);
  const candidates = [];
  for (const issue of issues) {
    if (!readLabelNames(issue?.labels?.nodes).includes(RUN_IMPLEMENT_LABEL)) continue;
    const item = readQueuedItem(issue, { statusField, openIssueNumbers });
    const isBlocked =
      item.size === "large" || item.openSubIssuesCount > 0 || item.deps.blockedByCount > 0;
    const latestFailure = isBlocked
      ? null
      : await readLatestFailure(github, repo, issue.number, issue);
    const picked = await pickIfEligible({
      ...intake,
      item: { ...item, latestFailure },
      issue,
      name: "work item",
      openIds,
    });
    candidates.push(...picked);
  }
  return candidates;
}

export function isManualDispatch(env) {
  return (
    String(env.IS_MANUAL_DISPATCH || "")
      .trim()
      .toLowerCase() === "true"
  );
}

export function writePayload(env, payload) {
  if (!env.PAYLOAD_FILE) {
    throw new Error("PAYLOAD_FILE is required.");
  }
  fs.writeFileSync(env.PAYLOAD_FILE, JSON.stringify(payload), "utf8");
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
  const { repo } = context;
  const trustedList = readTrustedList(env, (message) => core.warning(message));
  const openPullRequests = await listAllOpenPullRequests(github, repo, trustedList);
  const activeWork = await listActiveWork({ github, context, core });
  const repository = `${repo.owner}/${repo.repo}`;
  const { claimedIds } = resolveOccupiedState(openPullRequests, activeWork, [], [], repository);
  const stoppedOrders = [];
  const intake = {
    github,
    context,
    repo,
    core,
    trustedList,
    policyConfig,
    nowMs,
    claimedIds,
    stoppedOrders,
  };
  const number = Number(explicitIssue);
  const pick = isManualDispatch(env) ? pickManualIssue : pickExplicitIssue;
  const candidates =
    explicitIssue === ""
      ? await pickReadyIssues({ ...intake, openPullRequests })
      : await pick({ ...intake, number });
  core?.setOutput?.("stopped-orders", stoppedOrders.join(", "));
  const { enabled, lowWater, highWater, bypassTags } = policyConfig.workAdmission;
  writePayload(env, {
    candidates,
    activeWork,
    openPullRequests,
    nowIso: new Date(nowMs).toISOString(),
    statusField: policyConfig.statusField,
    maxConcurrent: policyConfig.maxConcurrent,
    conwip: { enabled, lowWater, highWater, bypassTags, bypassLabels: bypassTags },
  });
}
