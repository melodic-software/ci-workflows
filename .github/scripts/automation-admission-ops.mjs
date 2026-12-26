import fs from "node:fs";
import process from "node:process";

import { evaluateWorkEligibility } from "#automation-core/capabilities/work-admission";
import { asWorkItemId } from "#automation-core/types";

import { readTrustedList } from "../actions/check-trusted-trigger/trusted-actors.mjs";
import {
  parseLatestFailureMarker,
  readIssueField,
  readIssuePriority,
  readIssueSize,
  readIssueState,
  readLabelNames,
  UNREAD_COMMENTS,
} from "./automation-work-markers.mjs";
import {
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

const HARD_SKIP_REASONS = new Set([
  "size-exceeds-cap",
  "failure-circuit-breaker",
  "unread-comments",
  "parent-has-open-sub-issues",
]);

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
  let latestFailure;
  let gqlBlockedByNodes = [];
  let openSubIssuesCount = 0;
  let parent = null;
  try {
    const node = await fetchExplicitIssueNode(github, repo, issueNumber);
    if (node) {
      workStatus = readIssueField(node, statusFieldLower);
      gqlBlockedByNodes = node.blockedBy?.nodes || [];
      openSubIssuesCount = readOpenSubIssuesCount(node);
      parent = readParentIssue(node);
      latestFailure = await readLatestFailure(github, repo, issueNumber, node.comments);
    }
  } catch {
    latestFailure = undefined;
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
  const eligibility = evaluateWorkEligibility(
    {
      workItemId: asWorkItemId(String(issue.number)),
      state: readIssueState(issue),
      priority: readIssuePriority(issue, labels),
      labels,
      ...(workStatus ? { workStatus } : {}),
      ...(size ? { size } : {}),
      ready: isManualDispatch || workStatus === "agent-ready",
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
      },
      openIds: new Set([...explicitOpenNumbers].map((id) => asWorkItemId(id))),
      nowMs,
    },
  );
  const cooldownUntilIso = resolveCooldownIso(eligibility, latestFailure, nowMs);
  if (!isManualDispatch && HARD_SKIP_REASONS.has(eligibility.reasonCode)) {
    core?.info?.(`Skipping explicit work item #${issue.number}: ${eligibility.reason}.`);
    return [];
  }
  if (
    !isManualDispatch &&
    workStatus === "agent-ready" &&
    (await isIssueHeld({ github, repo, core, item: issue, trustedList, statusField }))
  ) {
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
      ready: isManualDispatch || workStatus === "agent-ready",
      explicitManualDispatch: isManualDispatch,
      blockedByIds: deps.blockedByIds,
      blockedByCount: deps.blockedByCount,
      openSubIssuesCount,
      ...(parent ? { parent } : {}),
      ...(cooldownUntilIso ? { cooldownUntilIso } : {}),
    },
  ];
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
  const candidates = [];
  if (explicitIssue === "") {
    const issues = await fetchReadyOpenIssueNodes(github, context.repo);
    const openIssueNumbers = new Set(
      issues.filter((item) => item && item.number !== undefined).map((item) => String(item.number)),
    );
    const openIds = new Set([...openIssueNumbers].map((id) => asWorkItemId(id)));
    for (const item of issues) {
      if (!item) continue;
      const workStatus = readIssueField(item, statusFieldLower);
      const labels = readLabelNames(item.labels?.nodes);
      const isMarkedReady = [workStatus, ...labels].some(
        (mark) => mark.trim().toLowerCase() === "agent-ready",
      );
      const size = readIssueSize(item, labels);
      const openSubIssuesCount = readOpenSubIssuesCount(item);
      const parent = readParentIssue(item);
      const latestFailure =
        isMarkedReady && size !== "large" && openSubIssuesCount === 0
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
          },
          openIds,
          nowMs,
        },
      );
      const cooldownUntilIso = resolveCooldownIso(eligibility, latestFailure, nowMs);
      if (HARD_SKIP_REASONS.has(eligibility.reasonCode)) {
        core?.info?.(`Skipping work item #${item.number}: ${eligibility.reason}.`);
        continue;
      }
      if (
        isMarkedReady &&
        (await isIssueHeld({
          github,
          repo: context.repo,
          core,
          item,
          trustedList,
          statusField,
        }))
      ) {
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
