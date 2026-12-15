import { readFileSync } from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";

import {
  evaluateActors,
  isListed,
  parseDeniedIds,
  stopped,
  writeOutputs,
} from "./actor-gate.mjs";
import { createGitHub, isFault } from "./github-client.mjs";
import {
  checkRerunner,
  fetchPull,
  HEAD_REF,
  isPlainObject,
  PR_NUMBER,
  REPOSITORY,
  resolveRunPull,
  SHA,
  Stop,
  trustedBaseSha,
} from "./pull-checks.mjs";
import { loadTrustedList, trustedListPath } from "./trusted-actors.mjs";

export { loadTrustedList, parseDeniedIds, REPOSITORY, Stop, writeOutputs };

const ENV_ID = /^[1-9][0-9]{0,14}$/;
export const FAULT_REASON = "read-fault";
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function evaluateTrigger({
  eventName,
  event,
  repository,
  list,
  deniedIds = new Set(),
  prNumber,
  lanesAppId = null,
  requirePr = "true",
  requireKind = "",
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
  ref = "",
  sha = "",
  issueAuthor = false,
  runId = "",
  runAttempt = "",
  github,
  sleep = defaultSleep,
  attemptTimeoutMs,
}) {
  const { ids } = list;
  if (
    typeof repository !== "string" ||
    !repository.includes("/") ||
    (requireKind !== "" && requireKind !== "human")
  ) {
    throw new Stop("no-pr");
  }
  if (requirePr === "false") {
    return evaluateActors({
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
      appFieldName,
      appFieldConfig,
      botSenderIds,
      trustedWorkflowRunPath,
      trustedWorkflowRunJob,
      trustedWorkflowRunConclusions,
      trustedWorkflowRunEvents,
      allowSchedule,
      ref,
      sha,
      issueAuthor,
      runId,
      runAttempt,
    });
  }
  if (requirePr !== "true") {
    throw new Stop("no-pr");
  }
  let pull;
  let actors = [event.sender];
  if (eventName === "pull_request") {
    pull = event.pull_request;
    if (!isPlainObject(pull)) throw new Stop("no-pr");
  } else if (eventName === "workflow_dispatch") {
    if (!PR_NUMBER.test(prNumber ?? "")) throw new Stop("no-pr");
    pull = await fetchPull(github, repository, prNumber, sleep);
  } else if (eventName === "workflow_run") {
    const run = event.workflow_run;
    if (run?.head_repository?.full_name !== repository) {
      throw new Stop("fork");
    }
    actors = [event.sender, run.actor, run.triggering_actor];
    pull = await resolveRunPull(github, repository, run, attemptTimeoutMs);
  } else {
    throw new Stop("no-pr");
  }
  if (pull.head?.repo?.full_name !== repository) {
    throw new Stop("fork");
  }
  if (
    !HEAD_REF.test(pull.head.ref ?? "") ||
    !SHA.test(pull.head.sha ?? "") ||
    !SHA.test(pull.base?.sha ?? "")
  ) {
    throw new Stop("no-pr");
  }
  const baseSha = trustedBaseSha(pull, event.repository?.default_branch);
  if (baseSha === "") {
    throw new Stop("untrusted-base");
  }
  if (
    actors.some(
      (actor) => Number.isInteger(actor?.id) && deniedIds.has(actor.id),
    )
  ) {
    throw new Stop("bot-actor");
  }
  if (!actors.every((actor) => isListed(ids, actor))) {
    throw new Stop("untrusted-actor");
  }
  await checkRerunner({
    github,
    repository,
    runId,
    runAttempt,
    pool: ids,
    deniedIds,
  });
  if (!isListed(ids, pull.user)) {
    throw new Stop("untrusted-author");
  }
  return {
    proceed: "true",
    reason: "ok",
    "pr-number": String(pull.number),
    "head-ref": pull.head.ref,
    "head-sha": pull.head.sha,
    "base-sha": baseSha,
    "pr-base-sha": pull.base.sha,
  };
}

export async function main({
  env = process.env,
  github,
  sleep = defaultSleep,
  attemptTimeoutMs,
} = {}) {
  let result;
  try {
    let list;
    let deniedIds;
    let botSenderIds;
    try {
      list = loadTrustedList(trustedListPath(env, env.TRUSTED_ACTORS_PATH));
      deniedIds = parseDeniedIds(env.DENIED_ACTOR_IDS);
      botSenderIds = parseDeniedIds(env.BOT_SENDER_IDS ?? "");
    } catch {
      throw new Stop("list-unreadable");
    }
    let event;
    try {
      event = JSON.parse(readFileSync(env.EVENT_PATH, "utf8"));
    } catch {
      throw new Stop("no-pr");
    }
    result = await evaluateTrigger({
      eventName: env.EVENT_NAME,
      event,
      repository: env.REPOSITORY,
      list,
      deniedIds,
      prNumber: env.PR_NUMBER,
      lanesAppId: ENV_ID.test(env.LANES_APP_ID ?? "")
        ? Number(env.LANES_APP_ID)
        : null,
      requirePr: env.REQUIRE_PR ?? "true",
      requireKind: env.REQUIRE_KIND ?? "",
      appLabel: env.APP_LABEL ?? "",
      appField:
        ENV_ID.test(env.APP_FIELD_ID ?? "") &&
        ENV_ID.test(env.APP_FIELD_OPTION ?? "")
          ? { id: env.APP_FIELD_ID, option: env.APP_FIELD_OPTION }
          : null,
      appFieldName:
        (env.APP_FIELD_NAME ?? "").trim() !== "" &&
        (env.APP_FIELD_OPTION_NAME ?? "").trim() !== ""
          ? {
              name: env.APP_FIELD_NAME.trim(),
              option: env.APP_FIELD_OPTION_NAME.trim(),
            }
          : null,
      appFieldConfig: (env.APP_FIELD_CONFIG ?? "").trim(),
      botSenderIds,
      trustedWorkflowRunPath: (env.TRUSTED_WORKFLOW_RUN_PATH ?? "").trim(),
      trustedWorkflowRunJob: (env.TRUSTED_WORKFLOW_RUN_JOB ?? "").trim(),
      trustedWorkflowRunConclusions: (
        env.TRUSTED_WORKFLOW_RUN_CONCLUSIONS ?? "success"
      ).trim(),
      trustedWorkflowRunEvents: (env.TRUSTED_WORKFLOW_RUN_EVENTS ?? "").trim(),
      allowSchedule: env.ALLOW_SCHEDULE === "true",
      ref: (env.TRIGGER_REF ?? env.GITHUB_REF ?? "").trim(),
      sha: (env.TRIGGER_SHA ?? "").trim(),
      issueAuthor: env.ISSUE_AUTHOR === "true",
      runId: env.GITHUB_RUN_ID ?? "",
      runAttempt: env.GITHUB_RUN_ATTEMPT ?? "",
      github:
        github ??
        createGitHub({
          token: env.GITHUB_TOKEN,
          apiUrl: env.GITHUB_API_URL || undefined,
        }),
      sleep,
      attemptTimeoutMs,
    });
  } catch (error) {
    const stop = error instanceof Stop;
    if (!stop) {
      console.log(
        `check-trusted-trigger: unexpected ${error?.name ?? "error"}; stopping`,
      );
    }
    const fault = stop ? error.fault : isFault(error);
    result = stopped(
      env.FAULT_REASON === "true" && fault
        ? FAULT_REASON
        : stop
          ? error.reason
          : "no-pr",
    );
  }
  try {
    writeOutputs(result, env.GITHUB_OUTPUT);
  } catch {
    console.log(
      "check-trusted-trigger: could not write outputs; the lane stays stopped",
    );
  }
  console.log(
    `check-trusted-trigger: proceed=${result.proceed} reason=${result.reason}`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await main();
}
