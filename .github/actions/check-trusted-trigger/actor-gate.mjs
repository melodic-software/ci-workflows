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
/** @import { AppCheck, IssueFilter, PushCheck } from "./types.ts" */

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
  await checkRerunner({
    github,
    repository,
    runId,
    runAttempt,
    pool,
    deniedIds,
  });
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
  if (eventName === "workflow_run" && trustedWorkflowRunPath !== "") {
    return checkTrustedWorkflowRun({
      github,
      repository,
      event,
      list,
      deniedIds,
      requireKind,
      lanesAppId,
      trustedWorkflowRunPath,
      trustedWorkflowRunJob,
      trustedWorkflowRunConclusions,
      trustedWorkflowRunEvents,
      runId,
      runAttempt,
    });
  }
  if (eventName === "schedule" && allowSchedule) {
    return checkScheduleTrigger({
      github,
      repository,
      event,
      list,
      deniedIds,
      requireKind,
      lanesAppId,
      ref,
      sha,
      runId,
      runAttempt,
    });
  }
  if (eventName !== "workflow_dispatch" && eventName !== "issues" && eventName !== "push") {
    throw new Stop("no-pr");
  }
  const pool = requireKind === "human" ? list.humans : list.ids;
  if (eventName === "push") {
    return checkPush({
      github,
      repository,
      event,
      pool,
      deniedIds,
      allowMergeQueuePush,
      runId,
      runAttempt,
    });
  }
  if (isListed(deniedIds, event.sender)) {
    throw new Stop("bot-actor");
  }
  if (
    eventName === "issues" &&
    issueAuthor &&
    (event.action !== "opened" ||
      !Number.isInteger(event.sender?.id) ||
      event.sender?.id !== event.issue?.user?.id)
  ) {
    throw new Stop("untrusted-actor");
  }
  const hasIssueFilter =
    parseAppLabels(appLabel).length > 0 || appField !== null || appFieldName !== null;
  if (
    eventName === "issues" &&
    requireKind === "human" &&
    hasIssueFilter &&
    lanesAppId !== null &&
    event.sender?.id === lanesAppId
  ) {
    return checkAppLabel({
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
    });
  }
  if (
    !isListed(pool, event.sender) &&
    !(event.sender?.type === "Bot" && isListed(botSenderIds, event.sender))
  ) {
    throw new Stop("untrusted-actor");
  }
  if (
    eventName === "issues" &&
    hasIssueFilter &&
    (event.action === "labeled" || event.action === "field_added")
  ) {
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
      throw new Stop("unmatched-trigger");
    }
    if (!PR_NUMBER.test(String(event.issue?.number ?? ""))) {
      throw new Stop("untrusted-actor");
    }
  }
  const rerunPool =
    String(runAttempt) === "1" && botSenderIds.has(event.sender?.id)
      ? new Set([...pool, event.sender?.id])
      : pool;
  await checkRerunner({
    github,
    repository,
    runId,
    runAttempt,
    pool: rerunPool,
    deniedIds,
  });
  return { ...stopped("ok"), proceed: "true" };
}
