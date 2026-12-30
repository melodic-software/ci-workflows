import process from "node:process";

import {
  ADMISSION_ACTIVE_WORK_STATUSES,
  ADMISSION_SOURCE_WORK_STATUS,
  ADMISSION_TARGET_WORK_STATUS,
} from "#automation-core/capabilities/work-admission";

import { readTrustedList } from "../actions/check-trusted-trigger/trusted-actors.mjs";
import { isTrustedPromotionAuthor } from "./automation-work-comments.mjs";
import {
  judgeWorkItem,
  readQueuedItem,
  toCandidate,
  toWorkItemIds,
} from "./automation-work-eligibility.mjs";
import {
  parseLatestFailureMarker,
  readIssueField,
  readIssueSize,
} from "./automation-work-markers.mjs";
import { applyOrgIssueFields, fetchOrgIssueFieldNodes } from "./automation-work-ops.mjs";
import {
  buildOpenNumberSet,
  fetchExplicitIssueNode,
  fetchIssueCommentsByRest,
  fetchReadyOpenIssueNodes,
  isIssueHeld,
  isManualDispatch,
  isPrivateRepoWithoutReadToken,
  listActiveWork,
  listAllOpenPullRequests,
  loadExplicitIssue,
  loadQueuePolicyConfig,
  readExplicitIssue,
  readExplicitItem,
  readLatestFailure,
  writePayload,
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

function pickAdmissible({ item, name, openIds, core, policyConfig, nowMs }) {
  const eligibility = judgeWorkItem(item, {
    policyConfig,
    requiredWorkStatus: ADMISSION_SOURCE_WORK_STATUS,
    openIds,
    nowMs,
  });
  const isManual = item.dispatch?.explicitManualDispatch === true;
  if (!isManual && HARD_SKIP_REASONS.has(eligibility.reasonCode)) {
    core?.info?.(`Skipping ${name} #${item.number}: ${eligibility.reason}.`);
    return [];
  }
  const cooldownUntilIso = resolveCooldownIso(eligibility, item.latestFailure, nowMs);
  return [{ ...toCandidate(item), ...(cooldownUntilIso ? { cooldownUntilIso } : {}) }];
}

function explainOutsiderSkip(name, number) {
  return `Skipping ${name} #${number}: outsider-authored issue requires human promotion to ${ADMISSION_TARGET_WORK_STATUS}.`;
}

function findExplicitSkip({ item, issue, trustedList, statusField }) {
  const name = "explicit work item";
  if (ACTIVE_WORK_STATUS_SET.has(item.workStatus)) {
    return `Skipping ${name} #${item.number}: ${statusField} is already '${item.workStatus}'.`;
  }
  return isTrustedIssueItem(issue, trustedList) ? null : explainOutsiderSkip(name, item.number);
}

async function pickExplicitIssue({ github, repo, number, isManual, trustedList, ...rules }) {
  const { core, policyConfig } = rules;
  const { statusField } = policyConfig;
  const issue = await loadExplicitIssue({ github, repo, number });
  const node = await fetchExplicitIssueNode(github, repo, number).catch(() => null);
  if (!isManual && !node) {
    core?.warning?.(
      `Skipping explicit work item #${issue.number}: could not verify current ${statusField} via GraphQL.`,
    );
    return [];
  }
  const latestFailure = node
    ? await readLatestFailure(github, repo, number, node.comments)
    : parseLatestFailureMarker(await fetchIssueCommentsByRest(github, repo, number));
  const { item, openIds } = await readExplicitItem({ github, repo, issue, node, statusField });
  const skip = isManual ? null : findExplicitSkip({ item, issue, trustedList, statusField });
  if (skip !== null) {
    core?.info?.(skip);
    return [];
  }
  return pickAdmissible({
    ...rules,
    item: {
      ...item,
      size: readIssueSize(issue, item.labels),
      latestFailure,
      dispatch: {
        ready: isManual || isMarkedSourceReady(item.workStatus, item.labels),
        explicitManualDispatch: isManual,
      },
    },
    name: "explicit work item",
    openIds,
  });
}

async function pickQueuedIssue({ github, repo, issue, openIssueNumbers, trustedList, ...rules }) {
  const { core, policyConfig } = rules;
  const { statusField } = policyConfig;
  const item = readQueuedItem(issue, { statusField, openIssueNumbers });
  if (ACTIVE_WORK_STATUS_SET.has(item.workStatus)) return [];
  const isReady = isMarkedSourceReady(item.workStatus, item.labels);
  if (isReady && !isTrustedIssueItem(issue, trustedList)) {
    core?.info?.(explainOutsiderSkip("work item", issue.number));
    return [];
  }
  const latestFailure =
    isReady && item.size !== "large" && item.openSubIssuesCount === 0
      ? await readLatestFailure(github, repo, issue.number, issue.comments)
      : parseLatestFailureMarker(issue.comments?.nodes);
  return pickAdmissible({ ...rules, item: { ...item, latestFailure }, name: "work item" });
}

async function isQueuedAgentReadyOccupied({
  github,
  repo,
  core,
  item,
  openIssueNumbers,
  openIds,
  trustedList,
  policyConfig,
  nowMs,
}) {
  const { statusField } = policyConfig;
  const { eligible } = judgeWorkItem(
    {
      ...readQueuedItem(item, { statusField, openIssueNumbers }),
      latestFailure: parseLatestFailureMarker(item.comments?.nodes),
    },
    { policyConfig, requiredWorkStatus: ADMISSION_TARGET_WORK_STATUS, openIds, nowMs },
  );
  if (!eligible) return false;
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
    const occupied =
      workStatus !== ADMISSION_TARGET_WORK_STATUS ||
      (await isQueuedAgentReadyOccupied({
        github,
        repo,
        core,
        item,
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

async function fetchOpenIssues(github, repo, isExplicit) {
  if (!isExplicit) return fetchReadyOpenIssueNodes(github, repo);
  if (typeof github.graphql !== "function") return [];
  return fetchReadyOpenIssueNodes(github, repo).catch(() => []);
}

function canListRuns({ rest }) {
  return [rest?.actions?.listWorkflowRunsForRepo, rest?.actions?.getWorkflowRun].some(
    (method) => typeof method === "function",
  );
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
  const { repo } = context;
  const policyConfig = loadQueuePolicyConfig(env, core);
  const trustedList = readTrustedList(env, (message) => core.warning(message));
  const openPullRequests = await listAllOpenPullRequests(github, repo, trustedList);
  const activeWork = canListRuns(github)
    ? await listActiveWork({ github, context, core, countsEverySharedRun: true })
    : [];

  const isExplicit = explicitIssue !== "";
  const isManual = isManualDispatch(env);
  const issues = await fetchOpenIssues(github, repo, isExplicit);
  const openIssueNumbers = buildOpenNumberSet(issues, openPullRequests);
  const openIds = toWorkItemIds(openIssueNumbers);
  const intake = { github, repo, core, trustedList, policyConfig, nowMs };
  await collectQueuedActiveOccupancy({
    ...intake,
    issues,
    openIssueNumbers,
    openIds,
    activeWork,
    excludeIssueNumber: isManual && isExplicit ? Number(explicitIssue) : null,
  });

  const candidates = isExplicit
    ? await pickExplicitIssue({ ...intake, number: Number(explicitIssue), isManual })
    : [];
  for (const issue of isExplicit ? [] : issues.filter(Boolean)) {
    candidates.push(...(await pickQueuedIssue({ ...intake, issue, openIssueNumbers, openIds })));
  }

  const parsedMax = Number(env.MAX_CONCURRENT || "");
  writePayload(env, {
    candidates,
    activeWork,
    openPullRequests,
    nowIso: new Date(nowMs).toISOString(),
    statusField: policyConfig.statusField,
    targetsFilter: splitCsvOrLines(env.TARGETS),
    scopeFilter: String(env.SCOPE || "").trim(),
    commandLabel: String(env.COMMAND_LABEL || "").trim(),
    ...(Number.isInteger(parsedMax) && parsedMax > 0 ? { maxConcurrent: parsedMax } : {}),
  });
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
