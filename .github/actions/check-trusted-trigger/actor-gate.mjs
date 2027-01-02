// @ts-check
import { printLine } from "./print-line.mjs";
import { checkRerunner, PR_NUMBER, Stop, splitTokens, stopped } from "./pull-checks.mjs";
import {
  checkScheduleTrigger,
  checkTrustedWorkflowRun,
  isDefaultBranchRef,
  MERGE_QUEUE_BOT_ID,
} from "./trusted-workflow-run.mjs";

export { stopped };

/** @import { Account, ActorIds, ActorOptions } from "./types.ts" */
/** @import { AppCheck, IssueSenderCheck, PushCheck } from "./types.ts" */
/** @import { SenderCheck, TriggerEvent } from "./types.ts" */

export function parseDeniedIds(value = "") {
  const tokens = splitTokens(value);
  if (!tokens.every((token) => /^[1-9][0-9]{0,15}$/.test(token))) {
    throw new Error("denied actor ids must be positive integers");
  }
  return new Set(tokens.map(Number));
}

/** @param {ActorIds} ids @param {Account} user */
export const isListed = (ids, user) => Number.isInteger(user?.id) && ids.has(user?.id);

/** @param {TriggerEvent} event @param {string} appLabel */
function findTriggerLabel({ action, label }, appLabel) {
  const isMatch = action === "labeled" && splitTokens(appLabel).includes(label?.name ?? "");
  return isMatch ? label?.name : undefined;
}

/** @param {AppCheck} params */
async function checkAppLabel({
  github,
  repository,
  event,
  list,
  deniedIds,
  lanesAppId,
  appLabel,
  runId,
  runAttempt,
}) {
  const label = findTriggerLabel(event, appLabel);
  if (label === undefined) {
    throw new Stop("bot-actor");
  }
  if (!PR_NUMBER.test(String(event.issue?.number ?? ""))) {
    throw new Stop("untrusted-actor");
  }
  printLine(`check-trusted-trigger: ${label} from the lanes App`);
  const pool = list.ids.has(lanesAppId) ? new Set([...list.humans, lanesAppId]) : list.humans;
  await checkRerunner({ github, repository, runId, runAttempt, pool, deniedIds });
  return { ...stopped("ok"), proceed: "true" };
}

/** @param {PushCheck} params */
async function checkPush({
  github,
  repository,
  event,
  pool,
  deniedIds,
  allowMergeQueuePush,
  runId,
  runAttempt,
}) {
  const { ref: pushedRef } = event;
  const mayBeQueueMerge =
    allowMergeQueuePush &&
    String(runAttempt) === "1" &&
    isDefaultBranchRef(event, repository, pushedRef);
  await checkRerunner({
    github,
    repository,
    runId,
    runAttempt,
    pool: mayBeQueueMerge ? new Set([...pool, MERGE_QUEUE_BOT_ID]) : pool,
    deniedIds,
  });
  return { ...stopped("ok"), proceed: "true" };
}

/** @param {SenderCheck} params */
function requireTrustedSender({ event: { sender }, pool, botSenderIds }) {
  const isTrustedBot = sender?.type === "Bot" && isListed(botSenderIds, sender);
  if (!isListed(pool, sender) && !isTrustedBot) {
    throw new Stop("untrusted-actor");
  }
}

/** @param {SenderCheck} params */
async function allowSender({ event: { sender }, pool, botSenderIds, ...request }) {
  const isBotSender = String(request.runAttempt) === "1" && botSenderIds.has(sender?.id);
  await checkRerunner({ ...request, pool: isBotSender ? new Set([...pool, sender?.id]) : pool });
  return { ...stopped("ok"), proceed: "true" };
}

/** @param {SenderCheck} params */
async function checkSender(params) {
  requireTrustedSender(params);
  return allowSender(params);
}

/** @param {TriggerEvent} event */
function requireOpenedByAuthor({ action, sender, issue }) {
  const isAuthor = Number.isInteger(sender?.id) && sender?.id === issue?.user?.id;
  if (action !== "opened" || !isAuthor) {
    throw new Stop("untrusted-actor");
  }
}

/** @param {TriggerEvent} event @param {string} appLabel */
function requireMatchingTrigger(event, appLabel) {
  if (findTriggerLabel(event, appLabel) === undefined) {
    throw new Stop("unmatched-trigger");
  }
  if (!PR_NUMBER.test(String(event.issue?.number ?? ""))) {
    throw new Stop("untrusted-actor");
  }
}

/** @param {IssueSenderCheck} params */
async function checkIssueSender({ issueAuthor, requireKind, lanesAppId, ...params }) {
  const { event, appLabel } = params;
  if (issueAuthor) requireOpenedByAuthor(event);
  const hasFilter = splitTokens(appLabel).length > 0;
  const isLanesApp = lanesAppId !== null && event.sender?.id === lanesAppId;
  const isListedClose = event.action === "closed" && isListed(params.botSenderIds, event.sender);
  if (hasFilter && requireKind === "human" && isLanesApp && !isListedClose) {
    return checkAppLabel({ ...params, lanesAppId });
  }
  requireTrustedSender(params);
  if (event.action === "field_added" || (hasFilter && event.action === "labeled")) {
    requireMatchingTrigger(event, appLabel);
  }
  return allowSender(params);
}

/** @param {ActorOptions} params */
export async function evaluateActors({
  github,
  repository,
  eventName,
  event,
  list,
  deniedIds,
  requireKind,
  lanesAppId = null,
  appLabel = "",
  botSenderIds = new Set(),
  trustedWorkflowRunPath = "",
  trustedWorkflowRunJob = "",
  trustedWorkflowRunConclusions = "success",
  trustedWorkflowRunEvents = "",
  allowSchedule = false,
  allowMergeQueuePush = false,
  ref = "",
  sha = "",
  issueAuthor = false,
  runId,
  runAttempt,
}) {
  const request = { github, repository, event, deniedIds, runId, runAttempt };
  const actorCheck = { ...request, list, requireKind, lanesAppId };
  if (eventName === "workflow_run" && trustedWorkflowRunPath !== "") {
    return checkTrustedWorkflowRun({
      ...actorCheck,
      trustedWorkflowRunPath,
      trustedWorkflowRunJob,
      trustedWorkflowRunConclusions,
      trustedWorkflowRunEvents,
    });
  }
  if (eventName === "schedule" && allowSchedule) {
    return checkScheduleTrigger({ ...actorCheck, ref, sha });
  }
  if (eventName !== "workflow_dispatch" && eventName !== "issues" && eventName !== "push") {
    throw new Stop("no-pr");
  }
  const pool = requireKind === "human" ? list.humans : list.ids;
  if (eventName === "push") {
    return checkPush({ ...request, pool, allowMergeQueuePush });
  }
  if (isListed(deniedIds, event.sender)) {
    throw new Stop("bot-actor");
  }
  if (eventName === "issues") {
    return checkIssueSender({ ...actorCheck, appLabel, pool, botSenderIds, issueAuthor });
  }
  return checkSender({ ...request, pool, botSenderIds });
}
