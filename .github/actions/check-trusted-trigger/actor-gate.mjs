// @ts-check
import {
  appTrigger,
  parseAppLabels,
  resolveAppFieldFromConfig,
  resolveAppFieldFromGraphQL,
} from "./app-field.mjs";
import { printLine } from "./print-line.mjs";
import { checkRerunner, PR_NUMBER, Stop, splitTokens, stopped } from "./pull-checks.mjs";
import {
  checkScheduleTrigger,
  checkTrustedWorkflowRun,
  isDefaultBranchRef,
  MERGE_QUEUE_BOT_ID,
} from "./trusted-workflow-run.mjs";

export { stopped };

/** @import { Account, ActorIds, ActorOptions, Trigger } from "./types.ts" */
/** @import { AppCheck, IssueFilter, IssueSenderCheck, PushCheck } from "./types.ts" */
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

/** @param {Trigger & IssueFilter} options */
async function resolveMatchingIssueTrigger({
  github,
  repository,
  event,
  appLabel,
  appField,
  appFieldName,
  appFieldConfig,
}) {
  let effectiveField = appField;
  if (effectiveField === null && appFieldName !== null && event.action === "field_added") {
    effectiveField =
      appFieldConfig === ""
        ? await resolveAppFieldFromGraphQL(github, repository, appFieldName)
        : resolveAppFieldFromConfig(appFieldConfig, appFieldName);
  }
  return appTrigger(event, appLabel, effectiveField);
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
  appField,
  appFieldName,
  appFieldConfig,
  runId,
  runAttempt,
}) {
  const trigger = await resolveMatchingIssueTrigger({
    github,
    repository,
    event,
    appLabel,
    appField,
    appFieldName,
    appFieldConfig,
  });
  if (trigger === null) {
    throw new Stop("bot-actor");
  }
  if (!PR_NUMBER.test(String(event.issue?.number ?? ""))) {
    throw new Stop("untrusted-actor");
  }
  printLine(`check-trusted-trigger: ${trigger} from the lanes App`);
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

/** @param {Trigger & IssueFilter} params */
async function requireMatchingTrigger(params) {
  if ((await resolveMatchingIssueTrigger(params)) === null) {
    throw new Stop("unmatched-trigger");
  }
  if (!PR_NUMBER.test(String(params.event.issue?.number ?? ""))) {
    throw new Stop("untrusted-actor");
  }
}

/** @param {IssueSenderCheck} params */
async function checkIssueSender({ issueAuthor, requireKind, lanesAppId, ...params }) {
  const { event, appLabel, appField, appFieldName } = params;
  if (issueAuthor) requireOpenedByAuthor(event);
  const hasFilter =
    parseAppLabels(appLabel).length > 0 || appField !== null || appFieldName !== null;
  const isLanesApp = lanesAppId !== null && event.sender?.id === lanesAppId;
  const isListedClose = event.action === "closed" && isListed(params.botSenderIds, event.sender);
  if (hasFilter && requireKind === "human" && isLanesApp && !isListedClose) {
    return checkAppLabel({ ...params, lanesAppId });
  }
  requireTrustedSender(params);
  if (hasFilter && (event.action === "labeled" || event.action === "field_added")) {
    await requireMatchingTrigger(params);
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
  appField = null,
  appFieldName = null,
  appFieldConfig = "",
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
    const filter = { appLabel, appField, appFieldName, appFieldConfig };
    return checkIssueSender({ ...actorCheck, ...filter, pool, botSenderIds, issueAuthor });
  }
  return checkSender({ ...request, pool, botSenderIds });
}
