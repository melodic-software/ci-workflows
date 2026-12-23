import fs from "node:fs";
import process from "node:process";
import { readTrustedList } from "../actions/check-trusted-trigger/trusted-actors.mjs";
import {
  getCandidateSkipReason,
  parseLatestFailureMarker,
  readIssueField,
  readIssuePriority,
  readIssueSize,
  readIssueState,
  readLabelNames,
} from "./automation-work-markers.mjs";
import {
  fetchExplicitIssueNode,
  fetchIssueCommentsByRest,
  fetchReadyOpenIssueNodes,
  isIssueHeld,
  isPrivateRepoWithoutReadToken,
  listActiveWork,
  listAllOpenPullRequests,
  readLatestFailure,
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

function resolveCooldownIso(skipReason, latestFailure, nowMs) {
  if (!skipReason || !/^in failure cooldown until /u.test(skipReason)) {
    return "";
  }
  const nextAfter = String(latestFailure?.nextAfter || "").trim();
  const nextAfterMs = Date.parse(nextAfter);
  if (!Number.isFinite(nextAfterMs) || nextAfterMs <= nowMs) {
    return "";
  }
  return nextAfter;
}

async function resolveExplicitOpenIssueNumbers({
  github,
  repo,
  candidateNumbers,
  gqlBlockedByNodes,
}) {
  const known = new Set();
  const closed = new Set();
  for (const node of Array.isArray(gqlBlockedByNodes)
    ? gqlBlockedByNodes
    : []) {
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
      if (
        Number(data.number) === Number(depId) &&
        readIssueState(data) === "closed"
      ) {
        closed.add(depId);
      }
    } catch {}
  }
  return new Set(candidateNumbers.filter((id) => !closed.has(id)));
}

async function fetchExplicitAdmissionCandidate({
  github,
  repo,
  issueNumber,
  isManualDispatch,
  core,
  nowMs,
  trustedList,
}) {
  const res = await withBoundedRetry(() =>
    github.rest.issues.get({ ...repo, issue_number: issueNumber }),
  );
  const issue = res.data;
  const labels = readLabelNames(issue.labels);
  let workStatus = "";
  let latestFailure;
  let gqlBlockedByNodes = [];
  try {
    const node = await fetchExplicitIssueNode(github, repo, issueNumber);
    if (node) {
      workStatus = readIssueField(node, "work status");
      gqlBlockedByNodes = node.blockedBy?.nodes || [];
      latestFailure = await readLatestFailure(
        github,
        repo,
        issueNumber,
        node.comments,
      );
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
  const skipReason = isManualDispatch
    ? ""
    : getCandidateSkipReason({ size, latestFailure, nowMs });
  const cooldownUntilIso = resolveCooldownIso(skipReason, latestFailure, nowMs);
  if (skipReason && !cooldownUntilIso) {
    core?.info?.(
      `Skipping explicit work item #${issue.number}: ${skipReason}.`,
    );
    return [];
  }
  if (
    !isManualDispatch &&
    workStatus === "agent-ready" &&
    (await isIssueHeld({ github, repo, core, item: issue, trustedList }))
  ) {
    return [];
  }
  const rawDeps = collectIssueDependencies(
    issue.body,
    labels,
    gqlBlockedByNodes,
    null,
  );
  const explicitOpenNumbers = await resolveExplicitOpenIssueNumbers({
    github,
    repo,
    candidateNumbers: rawDeps.blockedByIds,
    gqlBlockedByNodes,
  });
  const deps = collectIssueDependencies(
    issue.body,
    labels,
    gqlBlockedByNodes,
    explicitOpenNumbers,
  );
  return [
    {
      number: issue.number,
      state: readIssueState(issue),
      priority: readIssuePriority(issue, labels),
      labels,
      ...(workStatus ? { workStatus } : {}),
      ready: isManualDispatch || workStatus === "agent-ready",
      explicitManualDispatch: isManualDispatch,
      blockedByIds: deps.blockedByIds,
      blockedByCount: deps.blockedByCount,
      ...(cooldownUntilIso ? { cooldownUntilIso } : {}),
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
  if (await isPrivateRepoWithoutReadToken({ github, context, env })) {
    throw new Error(
      "Private repositories require broker-url and broker-audience for OIDC read token minting because admit-work-items workflow permissions omit pull-requests: read.",
    );
  }
  const trustedList = readTrustedList(env, (message) => core.warning(message));
  const openPullRequests = await listAllOpenPullRequests(
    github,
    context.repo,
    trustedList,
  );
  const activeWork =
    typeof github.rest?.actions?.getWorkflowRun === "function"
      ? await listActiveWork({ github, context, core })
      : [];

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
        core,
        nowMs,
        trustedList,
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
      const labels = readLabelNames(item.labels?.nodes);
      const isMarkedReady = [workStatus, ...labels].some(
        (mark) => mark.trim().toLowerCase() === "agent-ready",
      );
      const size = readIssueSize(item, labels);
      const latestFailure =
        isMarkedReady && size !== "large"
          ? await readLatestFailure(
              github,
              context.repo,
              item.number,
              item.comments,
            )
          : parseLatestFailureMarker(item.comments?.nodes);
      const skipReason = getCandidateSkipReason({ size, latestFailure, nowMs });
      const cooldownUntilIso = resolveCooldownIso(
        skipReason,
        latestFailure,
        nowMs,
      );
      if (skipReason && !cooldownUntilIso) {
        core?.info?.(`Skipping work item #${item.number}: ${skipReason}.`);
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
        }))
      ) {
        continue;
      }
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
        ...(cooldownUntilIso ? { cooldownUntilIso } : {}),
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
