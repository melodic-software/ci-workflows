import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import process from "node:process";

import {
  appTrigger,
  parseAppLabels,
  resolveAppFieldFromConfig,
  resolveAppFieldFromGraphQL,
} from "./app-field.mjs";
import {
  checkRerunner,
  PR_NUMBER,
  readRerunner,
  Stop,
  stopped,
} from "./pull-checks.mjs";
import {
  checkScheduleTrigger,
  checkTrustedWorkflowRun,
} from "./trusted-workflow-run.mjs";

export { stopped };

export function writeOutputs(outputs, outputPath = process.env.GITHUB_OUTPUT) {
  if (!outputPath) {
    throw new Error("GITHUB_OUTPUT is not set");
  }
  let text = "";
  for (const [name, value] of Object.entries(outputs)) {
    const delimiter = `ghadelimiter_${randomUUID()}`;
    const body = String(value);
    if (body.includes(delimiter)) {
      throw new Error(`output ${name} contains its delimiter`);
    }
    text += `${name}<<${delimiter}\n${body}\n${delimiter}\n`;
  }
  appendFileSync(outputPath, text);
}

export function parseDeniedIds(value = "") {
  const tokens = value.split(/[\s,]+/).filter(Boolean);
  if (!tokens.every((token) => /^[1-9][0-9]{0,15}$/.test(token))) {
    throw new Error("denied actor ids must be positive integers");
  }
  return new Set(tokens.map(Number));
}

export const isListed = (ids, user) =>
  Number.isInteger(user?.id) && ids.has(user.id);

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
  let effectiveField = appField;
  if (
    effectiveField === null &&
    appFieldName !== null &&
    event.action === "field_added"
  ) {
    effectiveField =
      appFieldConfig !== ""
        ? resolveAppFieldFromConfig(appFieldConfig, appFieldName, Stop)
        : await resolveAppFieldFromGraphQL(
            github,
            repository,
            appFieldName,
            Stop,
          );
  }
  const trigger = appTrigger(event, appLabel, effectiveField);
  if (trigger === null) {
    throw new Stop("bot-actor");
  }
  if (!PR_NUMBER.test(String(event.issue?.number ?? ""))) {
    throw new Stop("untrusted-actor");
  }
  console.log(`check-trusted-trigger: ${trigger} from the lanes App`);
  const rerunnerId = await readRerunner(github, repository, runId, runAttempt);
  if (deniedIds.has(rerunnerId)) {
    throw new Stop("untrusted-rerunner");
  }
  const isApp = rerunnerId === lanesAppId && list.ids.has(rerunnerId);
  if (!isApp && !list.humans.has(rerunnerId)) {
    throw new Stop("untrusted-rerunner");
  }
  return { ...stopped("ok"), proceed: "true" };
}

export async function evaluateActors({
  github,
  repository,
  eventName,
  event,
  list,
  deniedIds,
  requireKind,
  lanesAppId,
  appLabel,
  appField,
  appFieldName = null,
  appFieldConfig = "",
  botSenderIds = new Set(),
  trustedWorkflowRunPath = "",
  trustedWorkflowRunJob = "",
  trustedWorkflowRunConclusions = "success",
  trustedWorkflowRunEvents = "",
  allowSchedule = false,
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
  if (
    eventName !== "workflow_dispatch" &&
    eventName !== "issues" &&
    eventName !== "push"
  ) {
    throw new Stop("no-pr");
  }
  if (
    eventName !== "push" &&
    Number.isInteger(event.sender?.id) &&
    deniedIds.has(event.sender.id)
  ) {
    throw new Stop("bot-actor");
  }
  if (
    eventName === "issues" &&
    issueAuthor &&
    (event.action !== "opened" ||
      !Number.isInteger(event.sender?.id) ||
      event.sender.id !== event.issue?.user?.id)
  ) {
    throw new Stop("untrusted-actor");
  }
  if (
    eventName === "issues" &&
    requireKind === "human" &&
    (parseAppLabels(appLabel).length > 0 ||
      appField !== null ||
      appFieldName !== null) &&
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
  const pool = requireKind === "human" ? list.humans : list.ids;
  if (
    eventName !== "push" &&
    !isListed(pool, event.sender) &&
    !(event.sender?.type === "Bot" && isListed(botSenderIds, event.sender))
  ) {
    throw new Stop("untrusted-actor");
  }
  const first = String(runAttempt) === "1" && eventName !== "push";
  const rerunPool =
    first && botSenderIds.has(event.sender?.id)
      ? new Set([...pool, event.sender.id])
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
