import fs from "node:fs";
import process from "node:process";

import {
  ADMISSION_ACTIVE_WORK_STATUSES,
  ADMISSION_SOURCE_WORK_STATUS,
  ADMISSION_TARGET_WORK_STATUS,
  evaluateWorkEligibility,
} from "#automation-core/capabilities/work-admission";
import { asWorkItemId } from "#automation-core/types";

import { readTrustedList } from "../actions/check-trusted-trigger/trusted-actors.mjs";
import { isTrustedPromotionAuthor } from "./automation-work-comments.mjs";
import {
  parseLatestFailureMarker,
  readIssueField,
  readIssuePriority,
  readIssueSize,
  readIssueState,
  readLabelNames,
  UNREAD_COMMENTS,
} from "./automation-work-markers.mjs";
import { applyOrgIssueFields, fetchOrgIssueFieldNodes } from "./automation-work-ops.mjs";
import {
  buildOpenNumberSet,
  collectIssueDependencies,
  fetchExplicitIssueNode,
  fetchIssueCommentsByRest,
  fetchReadyOpenIssueNodes,
  isIssueHeld,
  isPrivateRepoWithoutReadToken,
  listActiveWork,
  listAllOpenPullRequests,
  loadQueuePolicyConfig,
  readExplicitIssue,
  readLatestFailure,
  readOpenSubIssuesCount,
  readParentIssue,
  resolveExplicitOpenIssueNumbers,
  withBoundedRetry,
} from "./automation-work-queue.mjs";

const ACTIVE_WORK_STATUS_SET = new Set(ADMISSION_ACTIVE_WORK_STATUSES);

const HARD_SKIP_REASONS = new Set([
  "size-exceeds-cap",
  "failure-circuit-breaker",
  "unread-comments",
  "parent-has-open-sub-issues",
]);

function isMarkedSourceReady(workStatus, labels) {
  if (workStatus !== "") return workStatus === ADMISSION_SOURCE_WORK_STATUS;
  return labels.some((label) => label.trim().toLowerCase() === ADMISSION_SOURCE_WORK_STATUS);
}

function isTrustedIssueItem(item, trustedList) {
  return isTrustedPromotionAuthor(
    item?.author ?? item?.user,
    item?.authorAssociation ?? item?.author_association,
    trustedList,
  );
}

function parseAdmittedIssueNumbers(rawJson) {
  const text = String(rawJson || "").trim();
  if (!text) return [];
  const parsed = JSON.parse(text);
  if (!Array.isArray(parsed)) {
    throw new Error("ADMITTED_IDS_JSON must be a JSON array of work item identifiers.");
  }
  const seen = new Set();
  const numbers = [];
  for (const raw of parsed) {
    const num = Number.parseInt(String(raw ?? "").trim(), 10);
    if (!Number.isSafeInteger(num) || num <= 0 || seen.has(num)) continue;
    seen.add(num);
    numbers.push(num);
  }
  return numbers;
}

function splitCsvOrLines(raw) {
  return String(raw || "")
    .split(/[\s,]+/u)
    .map((v) => v.trim())
    .filter(Boolean);
}

function toEligibilityFailure(latestFailure) {
  if (!latestFailure) return null;
  if (latestFailure === UNREAD_COMMENTS) {
    return { failureClass: "unread-comments", attempt: 0, unreadComments: true };
  }
  return latestFailure;
}

function resolveCooldownIso(eligibility, latestFailure, nowMs) {
  if (eligibility.reasonCode !== "active-cooldown") {
    return "";
  }
  const nextAfter = String(latestFailure?.nextAfter || "").trim();
  const nextAfterMs = Date.parse(nextAfter);
  if (!Number.isFinite(nextAfterMs) || nextAfterMs <= nowMs) {
    return "";
  }
  return nextAfter;
}

async function fetchExplicitAdmissionCandidate({
  github,
  repo,
  issueNumber,
  isManualDispatch,
  core,
  nowMs,
  trustedList,
  policyConfig,
}) {
  const statusField = policyConfig.statusField;
  const statusFieldLower = statusField.toLowerCase();
  const res = await withBoundedRetry(() =>
    github.rest.issues.get({ ...repo, issue_number: issueNumber }),
  );
  const issue = res.data;
  const labels = readLabelNames(issue.labels);
  let workStatus = "";
  let statusLookupSucceeded = false;
  let latestFailure;
  let gqlBlockedByNodes = [];
  let openSubIssuesCount = 0;
  let parent = null;
  try {
    const node = await fetchExplicitIssueNode(github, repo, issueNumber);
    if (node) {
      statusLookupSucceeded = true;
      workStatus = readIssueField(node, statusFieldLower);
      gqlBlockedByNodes = node.blockedBy?.nodes || [];
      openSubIssuesCount = readOpenSubIssuesCount(node);
      parent = readParentIssue(node);
      latestFailure = await readLatestFailure(github, repo, issueNumber, node.comments);
    }
  } catch {
    latestFailure = undefined;
  }
  if (!isManualDispatch && !statusLookupSucceeded) {
    core?.warning?.(
      `Skipping explicit work item #${issue.number}: could not verify current ${statusField} via GraphQL.`,
    );
    return [];
  }
  if (latestFailure === undefined) {
    latestFailure = parseLatestFailureMarker(
      await fetchIssueCommentsByRest(github, repo, issueNumber),
    );
  }
  const size = readIssueSize(issue, labels);
  const rawDeps = collectIssueDependencies(issue.body, labels, gqlBlockedByNodes, null);
  const explicitOpenNumbers = await resolveExplicitOpenIssueNumbers({
    github,
    repo,
    candidateNumbers: rawDeps.blockedByIds,
    gqlBlockedByNodes,
  });
  const deps = collectIssueDependencies(issue.body, labels, gqlBlockedByNodes, explicitOpenNumbers);
  const sourceReady = isMarkedSourceReady(workStatus, labels);
  if (!isManualDispatch && ACTIVE_WORK_STATUS_SET.has(workStatus)) {
    core?.info?.(
      `Skipping explicit work item #${issue.number}: ${statusField} is already '${workStatus}'.`,
    );
    return [];
  }
  if (!isManualDispatch && !isTrustedIssueItem(issue, trustedList)) {
    core?.info?.(
      `Skipping explicit work item #${issue.number}: outsider-authored issue requires human promotion to ${ADMISSION_TARGET_WORK_STATUS}.`,
    );
    return [];
  }
  const eligibility = evaluateWorkEligibility(
    {
      workItemId: asWorkItemId(String(issue.number)),
      state: readIssueState(issue),
      priority: readIssuePriority(issue, labels),
      labels,
      ...(workStatus ? { workStatus } : {}),
      ...(size ? { size } : {}),
      ready: isManualDispatch || sourceReady,
      explicitManualDispatch: isManualDispatch,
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
        requiredWorkStatus: ADMISSION_SOURCE_WORK_STATUS,
      },
      readyLabels: [ADMISSION_SOURCE_WORK_STATUS],
      openIds: new Set([...explicitOpenNumbers].map((id) => asWorkItemId(id))),
      nowMs,
    },
  );
  const cooldownUntilIso = resolveCooldownIso(eligibility, latestFailure, nowMs);
  if (!isManualDispatch && HARD_SKIP_REASONS.has(eligibility.reasonCode)) {
    core?.info?.(`Skipping explicit work item #${issue.number}: ${eligibility.reason}.`);
    return [];
  }
  return [
    {
      number: issue.number,
      state: readIssueState(issue),
      priority: readIssuePriority(issue, labels),
      labels,
      ...(workStatus ? { workStatus } : {}),
      ...(size ? { size } : {}),
      ready: isManualDispatch || sourceReady,
      explicitManualDispatch: isManualDispatch,
      blockedByIds: deps.blockedByIds,
      blockedByCount: deps.blockedByCount,
      openSubIssuesCount,
      ...(parent ? { parent } : {}),
      ...(cooldownUntilIso ? { cooldownUntilIso } : {}),
    },
  ];
}

async function isQueuedAgentReadyOccupied({
  github,
  repo,
  core,
  item,
  labels,
  openIssueNumbers,
  openIds,
  trustedList,
  policyConfig,
  nowMs,
}) {
  const statusField = policyConfig.statusField;
  const size = readIssueSize(item, labels);
  const openSubIssuesCount = readOpenSubIssuesCount(item);
  const deps = collectIssueDependencies(item.body, labels, item.blockedBy?.nodes, openIssueNumbers);
  const latestFailure = parseLatestFailureMarker(item.comments?.nodes);
  const eligibility = evaluateWorkEligibility(
    {
      workItemId: asWorkItemId(String(item.number)),
      state: "open",
      workStatus: ADMISSION_TARGET_WORK_STATUS,
      ...(size ? { size } : {}),
      priority: readIssuePriority(item, labels),
      labels,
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
        requiredWorkStatus: ADMISSION_TARGET_WORK_STATUS,
      },
      readyLabels: [ADMISSION_TARGET_WORK_STATUS],
      openIds,
      nowMs,
    },
  );
  if (!eligibility.eligible) return false;
  return !(await isIssueHeld({ github, repo, core, item, trustedList, statusField }));
}

async function collectQueuedActiveOccupancy({
  github,
  repo,
  core,
  issues,
  openIssueNumbers,
  openIds,
  activeWork,
  trustedList,
  policyConfig,
  nowMs,
  excludeIssueNumber,
}) {
  const statusFieldLower = policyConfig.statusField.toLowerCase();
  const seenActive = new Set(
    activeWork
      .map((entry) => entry?.issueNumber)
      .filter((num) => Number.isSafeInteger(num) && num > 0),
  );
  for (const item of issues) {
    if (!item || !Number.isSafeInteger(item.number)) continue;
    if (excludeIssueNumber !== null && item.number === excludeIssueNumber) continue;
    if (seenActive.has(item.number)) continue;
    const workStatus = readIssueField(item, statusFieldLower);
    if (!ACTIVE_WORK_STATUS_SET.has(workStatus)) continue;
    const labels = readLabelNames(item.labels?.nodes);
    const occupied =
      workStatus !== ADMISSION_TARGET_WORK_STATUS ||
      (await isQueuedAgentReadyOccupied({
        github,
        repo,
        core,
        item,
        labels,
        openIssueNumbers,
        openIds,
        trustedList,
        policyConfig,
        nowMs,
      }));
    if (occupied) {
      seenActive.add(item.number);
      activeWork.push({ issueNumber: item.number });
    }
  }
}

export async function fetchAdmissionState({
  github,
  context,
  core,
  env = process.env,
  now = () => Date.now(),
}) {
  const nowMs = now();
  const explicitIssue = readExplicitIssue(env);
  if (await isPrivateRepoWithoutReadToken({ github, context, env })) {
    throw new Error(
      "Private repositories require broker-url and broker-audience for OIDC read token minting because admit-work-items workflow permissions omit pull-requests: read.",
    );
  }
  const policyConfig = loadQueuePolicyConfig(env, core);
  const statusField = policyConfig.statusField;
  const statusFieldLower = statusField.toLowerCase();
  const trustedList = readTrustedList(env, (message) => core.warning(message));
  const openPullRequests = await listAllOpenPullRequests(github, context.repo, trustedList);
  const activeWork =
    typeof github.rest?.actions?.listWorkflowRunsForRepo === "function" ||
    typeof github.rest?.actions?.getWorkflowRun === "function"
      ? await listActiveWork({ github, context, core })
      : [];

  const isManualDispatch =
    String(env.IS_MANUAL_DISPATCH || "")
      .trim()
      .toLowerCase() === "true";
  const issues =
    explicitIssue === ""
      ? await fetchReadyOpenIssueNodes(github, context.repo)
      : typeof github.graphql === "function"
        ? await fetchReadyOpenIssueNodes(github, context.repo).catch(() => [])
        : [];
  const openIssueNumbers = buildOpenNumberSet(issues, openPullRequests);
  const openIds = new Set([...openIssueNumbers].map((id) => asWorkItemId(id)));
  await collectQueuedActiveOccupancy({
    github,
    repo: context.repo,
    core,
    issues,
    openIssueNumbers,
    openIds,
    activeWork,
    trustedList,
    policyConfig,
    nowMs,
    excludeIssueNumber: isManualDispatch && explicitIssue !== "" ? Number(explicitIssue) : null,
  });

  const candidates = [];
  if (explicitIssue === "") {
    for (const item of issues) {
      if (!item) continue;
      const workStatus = readIssueField(item, statusFieldLower);
      if (ACTIVE_WORK_STATUS_SET.has(workStatus)) continue;
      const labels = readLabelNames(item.labels?.nodes);
      const sourceReady = isMarkedSourceReady(workStatus, labels);
      if (sourceReady && !isTrustedIssueItem(item, trustedList)) {
        core?.info?.(
          `Skipping work item #${item.number}: outsider-authored issue requires human promotion to ${ADMISSION_TARGET_WORK_STATUS}.`,
        );
        continue;
      }
      const size = readIssueSize(item, labels);
      const openSubIssuesCount = readOpenSubIssuesCount(item);
      const parent = readParentIssue(item);
      const latestFailure =
        sourceReady && size !== "large" && openSubIssuesCount === 0
          ? await readLatestFailure(github, context.repo, item.number, item.comments)
          : parseLatestFailureMarker(item.comments?.nodes);
      const deps = collectIssueDependencies(
        item.body,
        labels,
        item.blockedBy?.nodes,
        openIssueNumbers,
      );
      const eligibility = evaluateWorkEligibility(
        {
          workItemId: asWorkItemId(String(item.number)),
          state: "open",
          ...(workStatus ? { workStatus } : {}),
          ...(size ? { size } : {}),
          priority: readIssuePriority(item, labels),
          labels,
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
            requiredWorkStatus: ADMISSION_SOURCE_WORK_STATUS,
          },
          readyLabels: [ADMISSION_SOURCE_WORK_STATUS],
          openIds,
          nowMs,
        },
      );
      const cooldownUntilIso = resolveCooldownIso(eligibility, latestFailure, nowMs);
      if (HARD_SKIP_REASONS.has(eligibility.reasonCode)) {
        core?.info?.(`Skipping work item #${item.number}: ${eligibility.reason}.`);
        continue;
      }
      candidates.push({
        number: item.number,
        state: "open",
        ...(workStatus ? { workStatus } : {}),
        ...(size ? { size } : {}),
        priority: readIssuePriority(item, labels),
        labels,
        blockedByIds: deps.blockedByIds,
        blockedByCount: deps.blockedByCount,
        openSubIssuesCount,
        ...(parent ? { parent } : {}),
        ...(cooldownUntilIso ? { cooldownUntilIso } : {}),
      });
    }
  } else {
    candidates.push(
      ...(await fetchExplicitAdmissionCandidate({
        github,
        repo: context.repo,
        issueNumber: Number(explicitIssue),
        isManualDispatch,
        core,
        nowMs,
        trustedList,
        policyConfig,
      })),
    );
  }

  const parsedMax = Number(env.MAX_CONCURRENT || "");
  const payload = {
    candidates,
    activeWork,
    openPullRequests,
    nowIso: new Date(nowMs).toISOString(),
    statusField,
    targetsFilter: splitCsvOrLines(env.TARGETS),
    scopeFilter: String(env.SCOPE || "").trim(),
    commandLabel: String(env.COMMAND_LABEL || "").trim(),
    ...(Number.isInteger(parsedMax) && parsedMax > 0 ? { maxConcurrent: parsedMax } : {}),
  };
  if (!env.PAYLOAD_FILE) {
    throw new Error("PAYLOAD_FILE is required.");
  }
  fs.writeFileSync(env.PAYLOAD_FILE, JSON.stringify(payload), "utf8");
  core?.setOutput?.("artifact-name", `automation-admission-${env.RUN_ATTEMPT}`);
}

export async function promoteAdmittedWorkItems({ github, context, core, env = process.env }) {
  const issueNumbers = parseAdmittedIssueNumbers(env.ADMITTED_IDS_JSON);
  if (issueNumbers.length === 0) {
    core?.info?.("No admitted work items to promote.");
    core?.setOutput?.("promoted-ids", "[]");
    core?.setOutput?.("promoted-count", "0");
    return;
  }
  const { statusField } = loadQueuePolicyConfig(env, core);
  const issueFieldNodes =
    typeof github?.graphql === "function"
      ? await fetchOrgIssueFieldNodes({ github, context })
      : undefined;
  const promoted = [];
  const failed = [];
  for (const issueNumber of issueNumbers) {
    const applied = await applyOrgIssueFields({
      github,
      context,
      core,
      issueNumber,
      data: {},
      workStatus: ADMISSION_TARGET_WORK_STATUS,
      statusField,
      issueFieldNodes,
      requireWorkStatusMatch: true,
    });
    if (applied) {
      promoted.push(String(issueNumber));
      core?.info?.(
        `Promoted work item #${issueNumber} (${statusField} -> ${ADMISSION_TARGET_WORK_STATUS}).`,
      );
    } else {
      failed.push(issueNumber);
    }
  }
  core?.setOutput?.("promoted-ids", JSON.stringify(promoted));
  core?.setOutput?.("promoted-count", String(promoted.length));
  if (failed.length > 0) {
    throw new Error(
      `Failed to promote admitted work item(s) to ${ADMISSION_TARGET_WORK_STATUS}: ${failed.map((n) => `#${n}`).join(", ")}.`,
    );
  }
}
