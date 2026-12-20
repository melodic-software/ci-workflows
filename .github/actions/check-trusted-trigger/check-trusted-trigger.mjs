import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import {
  loadOptionsOverlay,
  mergeActionOptions,
  stringifyOptionValue,
} from "../../scripts/merge-action-options.mts";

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

const TRIGGER_OPTION_SPECS = [
  {
    key: "event-name",
    envVar: "EVENT_NAME",
    defaultEnvVar: "OPT_DEFAULT_EVENT_NAME",
  },
  {
    key: "event-path",
    envVar: "EVENT_PATH",
    defaultEnvVar: "OPT_DEFAULT_EVENT_PATH",
  },
  { key: "standards-path", envVar: "STANDARDS_DIR", defaultValue: "" },
  { key: "pr-number", envVar: "PR_NUMBER", defaultValue: "" },
  { key: "denied-actor-ids", envVar: "DENIED_ACTOR_IDS", defaultValue: "" },
  { key: "lanes-app-id", envVar: "LANES_APP_ID", defaultValue: "" },
  { key: "require-kind", envVar: "REQUIRE_KIND", defaultValue: "" },
  { key: "app-label", envVar: "APP_LABEL", defaultValue: "" },
  { key: "app-field-id", envVar: "APP_FIELD_ID", defaultValue: "" },
  { key: "app-field-option", envVar: "APP_FIELD_OPTION", defaultValue: "" },
  { key: "app-field-name", envVar: "APP_FIELD_NAME", defaultValue: "" },
  {
    key: "app-field-option-name",
    envVar: "APP_FIELD_OPTION_NAME",
    defaultValue: "",
  },
  { key: "app-field-config", envVar: "APP_FIELD_CONFIG", defaultValue: "" },
  { key: "bot-sender-ids", envVar: "BOT_SENDER_IDS", defaultValue: "" },
  {
    key: "trusted-workflow-run-path",
    envVar: "TRUSTED_WORKFLOW_RUN_PATH",
    defaultValue: "",
  },
  {
    key: "trusted-workflow-run-job",
    envVar: "TRUSTED_WORKFLOW_RUN_JOB",
    defaultValue: "",
  },
  {
    key: "trusted-workflow-run-conclusions",
    envVar: "TRUSTED_WORKFLOW_RUN_CONCLUSIONS",
    defaultValue: "success",
  },
  {
    key: "trusted-workflow-run-events",
    envVar: "TRUSTED_WORKFLOW_RUN_EVENTS",
    defaultValue: "",
  },
  { key: "allow-schedule", envVar: "ALLOW_SCHEDULE", defaultValue: "false" },
  {
    key: "ref",
    envVar: "TRIGGER_REF",
    defaultEnvVar: "OPT_DEFAULT_TRIGGER_REF",
  },
  {
    key: "sha",
    envVar: "TRIGGER_SHA",
    defaultEnvVar: "OPT_DEFAULT_TRIGGER_SHA",
  },
  { key: "issue-author", envVar: "ISSUE_AUTHOR", defaultValue: "" },
  { key: "fault-reason", envVar: "FAULT_REASON", defaultValue: "" },
  { key: "require-pr", envVar: "REQUIRE_PR", defaultValue: "true" },
  {
    key: "switch-name",
    envVar: "VERIFY_TRIGGER_SWITCH_NAME",
    defaultValue: "",
  },
  {
    key: "switch-expected-value",
    envVar: "VERIFY_TRIGGER_SWITCH_EXPECTED_VALUE",
    defaultValue: "",
  },
  {
    key: "config-path",
    envVar: "AUTOMATION_CONFIG_PATH",
    defaultValue: "automation.json",
  },
  {
    key: "traceparent",
    envVar: "VERIFY_TRIGGER_TRACEPARENT",
    defaultValue: "",
  },
];

function camelToKebab(name) {
  return name.replace(/[A-Z]/gu, (ch) => `-${ch.toLowerCase()}`);
}

function extractAutomationTriggerDefaults(doc) {
  const section =
    doc?.triggers ??
    doc?.verifyTrigger ??
    doc?.capabilities?.["verify-trigger"]?.options;
  if (!section || typeof section !== "object" || Array.isArray(section)) {
    return {};
  }
  const out = {};
  for (const [k, v] of Object.entries(section)) {
    if (v === undefined || v === null) continue;
    out[k] = v;
    const kebab = camelToKebab(k);
    if (kebab !== k && !Object.hasOwn(section, kebab)) {
      out[kebab] = v;
    }
  }
  return out;
}

const DEFAULT_AUTOMATION_CONFIG_PATH = "automation.json";

function resolveConfigPathFromEnv(env) {
  const explicit = (env.AUTOMATION_CONFIG_PATH ?? "").trim();
  if (explicit !== "") return explicit;
  const rawOptions = (env.OPTIONS_JSON ?? "").trim();
  if (rawOptions !== "" && rawOptions !== "{}") {
    try {
      const parsed = JSON.parse(rawOptions);
      if (
        parsed &&
        typeof parsed === "object" &&
        typeof parsed["config-path"] === "string"
      ) {
        return parsed["config-path"].trim();
      }
    } catch {
      return "";
    }
  }
  return DEFAULT_AUTOMATION_CONFIG_PATH;
}

export function loadAutomationTriggerDefaults(env) {
  const configPath = resolveConfigPathFromEnv(env);
  if (configPath === "") return {};
  const workspace = (env.GITHUB_WORKSPACE ?? "").trim();
  if (workspace === "") return {};
  const resolvedRoot = path.resolve(workspace);
  const resolvedConfig = path.resolve(resolvedRoot, configPath);
  if (
    resolvedConfig !== resolvedRoot &&
    !resolvedConfig.startsWith(`${resolvedRoot}${path.sep}`)
  ) {
    return {};
  }
  if (!existsSync(resolvedConfig)) return {};
  try {
    return extractAutomationTriggerDefaults(
      JSON.parse(readFileSync(resolvedConfig, "utf8")),
    );
  } catch {
    return {};
  }
}

async function loadRemoteAutomationTriggerDefaults(env, event, github) {
  const configPath = resolveConfigPathFromEnv(env);
  if (
    configPath === "" ||
    configPath.includes("..") ||
    configPath.startsWith("/")
  ) {
    return {};
  }
  const repository = (env.REPOSITORY ?? "").trim();
  const defaultBranch = (event?.repository?.default_branch ?? "").trim();
  if (!repository.includes("/") || defaultBranch === "" || !github) {
    return {};
  }
  try {
    const encodedPath = configPath
      .split("/")
      .filter(Boolean)
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    const raw = await github(
      "GET",
      `/repos/${repository}/contents/${encodedPath}?ref=${encodeURIComponent(defaultBranch)}`,
      undefined,
      { Accept: "application/vnd.github.raw+json" },
    );
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    return extractAutomationTriggerDefaults(parsed);
  } catch {
    return {};
  }
}

function readPublicOption(explicitValue, key, overlay, fallback) {
  const explicit = (explicitValue ?? "").trim();
  if (explicit !== "") return explicit;
  if (
    Object.hasOwn(overlay, key) &&
    overlay[key] !== undefined &&
    overlay[key] !== null
  ) {
    return stringifyOptionValue(overlay[key]).trim();
  }
  if (
    fallback !== undefined &&
    Object.hasOwn(fallback, key) &&
    fallback[key] !== undefined &&
    fallback[key] !== null
  ) {
    return stringifyOptionValue(fallback[key]).trim();
  }
  return "";
}

function resolveAppFieldName(rawEnv, fallbackOptions = {}) {
  const overlay = loadOptionsOverlay({
    env: {
      OPTIONS_JSON: rawEnv.OPTIONS_JSON,
      OPTIONS_PAYLOAD_FILE: rawEnv.OPTIONS_PAYLOAD_FILE,
    },
    forbiddenKeys: ["github-token"],
  });
  const name = readPublicOption(
    rawEnv.APP_FIELD_NAME,
    "app-field-name",
    overlay,
    fallbackOptions,
  );
  const option = readPublicOption(
    rawEnv.APP_FIELD_OPTION_NAME,
    "app-field-option-name",
    overlay,
    fallbackOptions,
  );
  return name !== "" && option !== "" ? { name, option } : null;
}

export function resolveTrustedTriggerEnv(rawEnv, remoteFallback = {}) {
  const localFallback = loadAutomationTriggerDefaults(rawEnv);
  const fallbackOptions =
    Object.keys(localFallback).length > 0 ? localFallback : remoteFallback;
  return mergeActionOptions({
    env: rawEnv,
    specs: TRIGGER_OPTION_SPECS,
    forbiddenKeys: ["github-token"],
    ...(Object.keys(fallbackOptions).length > 0 ? { fallbackOptions } : {}),
  });
}

export async function main({
  env: rawEnv = process.env,
  github,
  sleep = defaultSleep,
  attemptTimeoutMs,
} = {}) {
  let env = rawEnv;
  let result;
  try {
    let initialEnv;
    try {
      initialEnv = resolveTrustedTriggerEnv(rawEnv);
    } catch {
      throw new Stop("list-unreadable");
    }
    env = initialEnv;
    let event;
    try {
      event = JSON.parse(readFileSync(env.EVENT_PATH, "utf8"));
    } catch {
      throw new Stop("no-pr");
    }
    const client =
      github ??
      createGitHub({
        token: env.GITHUB_TOKEN,
        apiUrl: env.GITHUB_API_URL || undefined,
      });
    const localDefaults = loadAutomationTriggerDefaults(rawEnv);
    let remoteDefaults = {};
    if (
      resolveConfigPathFromEnv(env) !== "" &&
      Object.keys(localDefaults).length === 0
    ) {
      remoteDefaults = await loadRemoteAutomationTriggerDefaults(
        env,
        event,
        client,
      );
      if (Object.keys(remoteDefaults).length > 0) {
        env = resolveTrustedTriggerEnv(rawEnv, remoteDefaults);
      }
    }
    const effectiveDefaults =
      Object.keys(localDefaults).length > 0 ? localDefaults : remoteDefaults;
    const appFieldName = resolveAppFieldName(rawEnv, effectiveDefaults);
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
      appFieldName,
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
      github: client,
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
  const outputs = {
    ...result,
    ...(env.VERIFY_TRIGGER_SWITCH_NAME !== undefined ||
    env.VERIFY_TRIGGER_SWITCH_EXPECTED_VALUE !== undefined
      ? {
          "switch-name": (env.VERIFY_TRIGGER_SWITCH_NAME ?? "").trim(),
          "switch-expected-value": (
            env.VERIFY_TRIGGER_SWITCH_EXPECTED_VALUE ?? ""
          ).trim(),
        }
      : {}),
    traceparent: (env.VERIFY_TRIGGER_TRACEPARENT ?? "").trim(),
  };
  try {
    writeOutputs(outputs, env.GITHUB_OUTPUT);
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
