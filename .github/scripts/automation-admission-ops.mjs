import fs from "node:fs";
import process from "node:process";
import {
  getCandidateSkipReason,
  parseLatestFailureMarker,
  readIssueField,
  readIssuePriority,
  readIssueSize,
} from "./automation-work-markers.mjs";
import {
  fetchExplicitIssueNode,
  fetchReadyOpenIssueNodes,
  listAllOpenPullRequests,
  resolveActiveRunIssueNumber,
  withBoundedRetry,
} from "./automation-work-queue.mjs";

const BLOCKED_BY_PATTERN =
  /\b(?:blocked\s+by|depends\s+on)\s+#([1-9][0-9]*)\b/giu;

function collectIssueDependencies(
  body,
  labels,
  gqlBlockedByNodes,
  openIssueNumbers,
) {
  const text = String(body || "");
  const ids = new Set();
  const openIds = new Set();
  const closedIds = new Set();

  for (const node of Array.isArray(gqlBlockedByNodes)
    ? gqlBlockedByNodes
    : []) {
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

  BLOCKED_BY_PATTERN.lastIndex = 0;
  for (const match of text.matchAll(BLOCKED_BY_PATTERN)) {
    const id = match[1];
    if (!id) continue;
    ids.add(id);
    if (closedIds.has(id)) continue;
    if (openIssueNumbers === null || openIssueNumbers.has(id)) {
      openIds.add(id);
    }
  }

  const hasBlockedLabel = (labels || []).some((l) =>
    /^(?:blocked|status:blocked)$/iu.test(String(l).trim()),
  );
  return {
    blockedByIds: [...ids],
    blockedByCount: openIds.size > 0 ? openIds.size : hasBlockedLabel ? 1 : 0,
  };
}

function splitCsvOrLines(raw) {
  return String(raw || "")
    .split(/[\s,]+/u)
    .map((v) => v.trim())
    .filter(Boolean);
}

async function fetchExplicitAdmissionCandidate({
  github,
  repo,
  issueNumber,
  isManualDispatch,
  nowMs,
}) {
  const res = await withBoundedRetry(() =>
    github.rest.issues.get({ ...repo, issue_number: issueNumber }),
  );
  const issue = res.data;
  const labels = (issue.labels || [])
    .map((l) => (typeof l === "string" ? l : l.name || ""))
    .filter(Boolean);
  const state =
    String(issue.state || "open")
      .trim()
      .toLowerCase() === "closed"
      ? "closed"
      : "open";
  let workStatus = "";
  let comments = [];
  let gqlBlockedByNodes = [];
  try {
    const node = await fetchExplicitIssueNode(github, repo, issueNumber);
    if (node) {
      workStatus = readIssueField(node, "work status");
      comments = node.comments?.nodes || [];
      gqlBlockedByNodes = node.blockedBy?.nodes || [];
    }
  } catch {
    comments = [];
  }
  if (
    comments.length === 0 &&
    typeof github.rest?.issues?.listComments === "function"
  ) {
    const commentsRes = await withBoundedRetry(() =>
      github.rest.issues.listComments({
        ...repo,
        issue_number: issueNumber,
        per_page: 30,
      }),
    );
    comments = commentsRes?.data || [];
  }
  const latestFailure = parseLatestFailureMarker(comments);
  const size = readIssueSize(issue, labels);
  const skipReason = isManualDispatch
    ? ""
    : getCandidateSkipReason({ size, latestFailure, nowMs });
  const deps = collectIssueDependencies(
    issue.body,
    labels,
    gqlBlockedByNodes,
    null,
  );
  return [
    {
      number: issue.number,
      state,
      priority: readIssuePriority(issue, labels),
      labels,
      ...(workStatus ? { workStatus } : {}),
      ready: isManualDispatch || workStatus === "agent-ready",
      explicitManualDispatch: isManualDispatch,
      blockedByIds: deps.blockedByIds,
      blockedByCount: deps.blockedByCount,
      ...(skipReason === "active-cooldown" && latestFailure?.nextAfter
        ? { cooldownUntilIso: latestFailure.nextAfter }
        : {}),
    },
  ];
}

/** Collect open work items, active workflow runs, and open PRs for deterministic admission. */
export async function fetchAdmissionState({
  github,
  context,
  core,
  env = process.env,
  now = () => Date.now(),
}) {
  const nowMs = now();
  const explicitRaw = (env.EXPLICIT_ISSUE || "").trim();
  if (explicitRaw !== "" && !/^[1-9][0-9]*$/u.test(explicitRaw)) {
    throw new Error("issue-number / work-item-id must be a positive integer.");
  }
  const openPullRequests = await listAllOpenPullRequests(github, context.repo);
  const activeWork = [];
  if (typeof github.rest?.actions?.getWorkflowRun === "function") {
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
        for (const run of activeRuns.data?.workflow_runs || []) {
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
      core?.info?.(
        `Skipping active workflow-run CONWIP check: ${error?.message || error}`,
      );
    }
  }

  const isManualDispatch =
    String(env.IS_MANUAL_DISPATCH || "")
      .trim()
      .toLowerCase() === "true";
  const candidates = [];
  if (explicitRaw !== "") {
    candidates.push(
      ...(await fetchExplicitAdmissionCandidate({
        github,
        repo: context.repo,
        issueNumber: Number(explicitRaw),
        isManualDispatch,
        nowMs,
      })),
    );
  } else {
    const issues = await fetchReadyOpenIssueNodes(github, context.repo);
    const openIssueNumbers = new Set(
      issues
        .filter((item) => item && item.number !== undefined)
        .map((item) => String(item.number)),
    );
    for (const item of issues) {
      if (!item) continue;
      const workStatus = readIssueField(item, "work status");
      const labels = (item.labels?.nodes || [])
        .map((l) => l?.name || "")
        .filter(Boolean);
      const latestFailure = parseLatestFailureMarker(item.comments?.nodes);
      const size = readIssueSize(item, labels);
      const skipReason = getCandidateSkipReason({ size, latestFailure, nowMs });
      const deps = collectIssueDependencies(
        item.body,
        labels,
        item.blockedBy?.nodes,
        openIssueNumbers,
      );
      candidates.push({
        number: item.number,
        state: "open",
        ...(workStatus ? { workStatus } : {}),
        priority: readIssuePriority(item, labels),
        labels,
        blockedByIds: deps.blockedByIds,
        blockedByCount: deps.blockedByCount,
        ...(skipReason === "active-cooldown" && latestFailure?.nextAfter
          ? { cooldownUntilIso: latestFailure.nextAfter }
          : {}),
      });
    }
  }

  const parsedMax = Number(env.MAX_CONCURRENT || "");
  const payload = {
    candidates,
    activeWork,
    openPullRequests,
    nowIso: new Date(nowMs).toISOString(),
    targetsFilter: splitCsvOrLines(env.TARGETS),
    scopeFilter: String(env.SCOPE || "").trim(),
    commandLabel: String(env.COMMAND_LABEL || "").trim(),
    ...(Number.isInteger(parsedMax) && parsedMax > 0
      ? { maxConcurrent: parsedMax }
      : {}),
  };
  if (!env.PAYLOAD_FILE) {
    throw new Error("PAYLOAD_FILE is required.");
  }
  fs.writeFileSync(env.PAYLOAD_FILE, JSON.stringify(payload), "utf8");
  core?.setOutput?.("artifact-name", `automation-admission-${env.RUN_ATTEMPT}`);
}
