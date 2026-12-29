// @ts-check
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { writeGithubOutputs } from "#automation-core/runtime";

import {
  loadOptionsOverlay,
  mergeActionOptions,
  stringifyOptionValue,
} from "../../scripts/merge-action-options.mts";
import { evaluateActors, isListed, parseDeniedIds, stopped } from "./actor-gate.mjs";
import { createGitHub, isFault } from "./github-client.mjs";
import { printLine } from "./print-line.mjs";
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
import { TRIGGER_OPTION_SPECS } from "./trigger-options.mjs";
import { loadTrustedList, trustedListPath } from "./trusted-actors.mjs";

export { loadTrustedList, parseDeniedIds, REPOSITORY, Stop };

/** @import { Dependencies, GitHub, Sleep, TriggerEvent, TriggerOptions } from "./types.ts" */
/** @import { AutomationConfig, Options, ReadPublicOption } from "./types.ts" */
/** @import { Account, PullActors, PullDetails, PullRequestTrigger } from "./types.ts" */

const ENV_ID = /^[1-9][0-9]{0,14}$/;
export const FAULT_REASON = "read-fault";
/** @type {Sleep} */
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** @param {PullRequestTrigger} params @returns {Promise<{ pull: PullDetails, actors: Account[] }>} */
async function readPull({
  eventName,
  event,
  repository,
  prNumber,
  github,
  sleep,
  attemptTimeoutMs,
}) {
  if (eventName === "pull_request") {
    if (!isPlainObject(event.pull_request)) throw new Stop("no-pr");
    return { pull: event.pull_request, actors: [event.sender] };
  }
  if (eventName === "workflow_dispatch") {
    if (!PR_NUMBER.test(prNumber ?? "")) throw new Stop("no-pr");
    const pull = await fetchPull(github, repository, prNumber, sleep);
    return { pull, actors: [event.sender] };
  }
  if (eventName !== "workflow_run") {
    throw new Stop("no-pr");
  }
  const run = event.workflow_run;
  if (run?.head_repository?.full_name !== repository) {
    throw new Stop("fork");
  }
  const pull = await resolveRunPull(github, repository, run, attemptTimeoutMs);
  return { pull, actors: [event.sender, run.actor, run.triggering_actor] };
}

/** @param {PullDetails} pull @param {string} repository */
function readHead({ head, base }, repository) {
  if (head?.repo?.full_name !== repository) {
    throw new Stop("fork");
  }
  if (!HEAD_REF.test(head.ref ?? "") || !SHA.test(head.sha ?? "") || !SHA.test(base?.sha ?? "")) {
    throw new Stop("no-pr");
  }
  return head;
}

/** @param {PullActors} params */
async function checkPullActors({ ids, actors, author, ...request }) {
  if (actors.some((actor) => isListed(request.deniedIds, actor))) {
    throw new Stop("bot-actor");
  }
  if (!actors.every((actor) => isListed(ids, actor))) {
    throw new Stop("untrusted-actor");
  }
  await checkRerunner({ ...request, pool: ids });
  if (!isListed(ids, author)) {
    throw new Stop("untrusted-author");
  }
}

/** @param {TriggerOptions} params */
export async function evaluateTrigger({
  eventName,
  event,
  repository,
  list,
  deniedIds = new Set(),
  prNumber,
  requirePr = "true",
  requireKind = "",
  runId = "",
  runAttempt = "",
  github,
  sleep = defaultSleep,
  attemptTimeoutMs,
  ...actorOptions
}) {
  if (
    typeof repository !== "string" ||
    !repository.includes("/") ||
    (requireKind !== "" && requireKind !== "human")
  ) {
    throw new Stop("no-pr");
  }
  const request = { github, repository, event, deniedIds, runId, runAttempt };
  if (requirePr === "false") {
    return evaluateActors({ ...request, eventName, list, requireKind, ...actorOptions });
  }
  if (requirePr !== "true") {
    throw new Stop("no-pr");
  }
  const { pull, actors } = await readPull({
    ...request,
    eventName,
    prNumber,
    sleep,
    attemptTimeoutMs,
  });
  const head = readHead(pull, repository);
  const baseSha = trustedBaseSha(pull, event.repository?.default_branch);
  if (baseSha === "") {
    throw new Stop("untrusted-base");
  }
  await checkPullActors({ ...request, ids: list.ids, actors, author: pull.user });
  return {
    proceed: "true",
    reason: "ok",
    "pr-number": String(pull.number),
    "head-ref": head.ref,
    "head-sha": head.sha,
    "base-sha": baseSha,
    "pr-base-sha": pull.base?.sha,
  };
}

/** @param {string} name */
function camelToKebab(name) {
  return name.replace(/[A-Z]/gu, (ch) => `-${ch.toLowerCase()}`);
}

/** @param {AutomationConfig | null} doc */
function extractAutomationTriggerDefaults(doc) {
  const section =
    doc?.triggers ?? doc?.verifyTrigger ?? doc?.capabilities?.["verify-trigger"]?.options;
  if (!isPlainObject(section)) {
    return {};
  }
  /** @type {Options} */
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

/** @param {NodeJS.ProcessEnv} env */
function resolveConfigPathFromEnv(env) {
  const explicit = (env.AUTOMATION_CONFIG_PATH ?? "").trim();
  if (explicit !== "") return explicit;
  const rawOptions = (env.OPTIONS_JSON ?? "").trim();
  if (rawOptions !== "" && rawOptions !== "{}") {
    try {
      /** @type {Options | null} */
      const parsed = JSON.parse(rawOptions);
      if (parsed && typeof parsed === "object" && typeof parsed["config-path"] === "string") {
        return parsed["config-path"].trim();
      }
    } catch {
      return "";
    }
  }
  return DEFAULT_AUTOMATION_CONFIG_PATH;
}

/** @param {NodeJS.ProcessEnv} env */
export function loadAutomationTriggerDefaults(env) {
  const configPath = resolveConfigPathFromEnv(env);
  if (configPath === "") return {};
  const workspace = (env.GITHUB_WORKSPACE ?? "").trim();
  if (workspace === "") return {};
  const resolvedRoot = path.resolve(workspace);
  const resolvedConfig = path.resolve(resolvedRoot, configPath);
  if (resolvedConfig !== resolvedRoot && !resolvedConfig.startsWith(`${resolvedRoot}${path.sep}`)) {
    return {};
  }
  if (!existsSync(resolvedConfig)) return {};
  try {
    return extractAutomationTriggerDefaults(JSON.parse(readFileSync(resolvedConfig, "utf8")));
  } catch {
    return {};
  }
}

/** @param {NodeJS.ProcessEnv} env @param {TriggerEvent} event @param {GitHub} github */
async function loadRemoteAutomationTriggerDefaults(env, event, github) {
  const configPath = resolveConfigPathFromEnv(env);
  if (configPath === "" || configPath.includes("..") || configPath.startsWith("/")) {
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
    /** @type {AutomationConfig | null} */
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    return extractAutomationTriggerDefaults(parsed);
  } catch {
    return {};
  }
}

/** @type {ReadPublicOption} */
function readPublicOption(explicitValue, key, overlay, fallback) {
  const explicit = (explicitValue ?? "").trim();
  if (explicit !== "") return explicit;
  if (Object.hasOwn(overlay, key) && overlay[key] !== undefined && overlay[key] !== null) {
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

/** @param {NodeJS.ProcessEnv} rawEnv @param {Options} [fallbackOptions] */
function resolveAppFieldName(rawEnv, fallbackOptions = {}) {
  const overlay = loadOptionsOverlay({
    env: {
      OPTIONS_JSON: rawEnv.OPTIONS_JSON,
      OPTIONS_PAYLOAD_FILE: rawEnv.OPTIONS_PAYLOAD_FILE,
    },
    forbiddenKeys: ["github-token"],
  });
  const name = readPublicOption(rawEnv.APP_FIELD_NAME, "app-field-name", overlay, fallbackOptions);
  const option = readPublicOption(
    rawEnv.APP_FIELD_OPTION_NAME,
    "app-field-option-name",
    overlay,
    fallbackOptions,
  );
  return name !== "" && option !== "" ? { name, option } : null;
}

/** @param {NodeJS.ProcessEnv} rawEnv @param {Options} [remoteFallback] */
export function resolveTrustedTriggerEnv(rawEnv, remoteFallback = {}) {
  const localFallback = loadAutomationTriggerDefaults(rawEnv);
  const fallbackOptions = Object.keys(localFallback).length > 0 ? localFallback : remoteFallback;
  return mergeActionOptions({
    env: rawEnv,
    specs: TRIGGER_OPTION_SPECS,
    forbiddenKeys: ["github-token"],
    fallbackOptions,
  });
}

/** @template Value @param {string} reason @param {() => Value} read */
function readOrStop(reason, read) {
  try {
    return read();
  } catch {
    throw new Stop(reason);
  }
}

/** @param {NodeJS.ProcessEnv} env */
function readActorLists(env) {
  return {
    list: loadTrustedList(trustedListPath(env, env.TRUSTED_ACTORS_PATH)),
    deniedIds: parseDeniedIds(env.DENIED_ACTOR_IDS),
    botSenderIds: parseDeniedIds(env.BOT_SENDER_IDS ?? ""),
  };
}

/** @param {NodeJS.ProcessEnv} env */
function readTriggerOptions(env) {
  /** @param {string} name */
  const text = (name, fallback = "") => env[name] ?? fallback;
  const lanesAppId = text("LANES_APP_ID");
  const appField = { id: text("APP_FIELD_ID"), option: text("APP_FIELD_OPTION") };
  const hasAppField = ENV_ID.test(appField.id) && ENV_ID.test(appField.option);
  return {
    ...readOrStop("list-unreadable", () => readActorLists(env)),
    eventName: env.EVENT_NAME,
    repository: env.REPOSITORY,
    prNumber: env.PR_NUMBER,
    lanesAppId: ENV_ID.test(lanesAppId) ? Number(lanesAppId) : null,
    requirePr: text("REQUIRE_PR", "true"),
    requireKind: text("REQUIRE_KIND"),
    appLabel: text("APP_LABEL"),
    appField: hasAppField ? appField : null,
    appFieldConfig: text("APP_FIELD_CONFIG").trim(),
    trustedWorkflowRunPath: text("TRUSTED_WORKFLOW_RUN_PATH").trim(),
    trustedWorkflowRunJob: text("TRUSTED_WORKFLOW_RUN_JOB").trim(),
    trustedWorkflowRunConclusions: text("TRUSTED_WORKFLOW_RUN_CONCLUSIONS", "success").trim(),
    trustedWorkflowRunEvents: text("TRUSTED_WORKFLOW_RUN_EVENTS").trim(),
    allowSchedule: env.ALLOW_SCHEDULE === "true",
    allowMergeQueuePush: env.ALLOW_MERGE_QUEUE_PUSH === "true",
    ref: text("TRIGGER_REF", text("GITHUB_REF")).trim(),
    sha: text("TRIGGER_SHA").trim(),
    issueAuthor: env.ISSUE_AUTHOR === "true",
    runId: text("GITHUB_RUN_ID"),
    runAttempt: text("GITHUB_RUN_ATTEMPT"),
  };
}

/** @param {unknown} error @param {NodeJS.ProcessEnv} env */
function readStopReason(error, env) {
  const isStop = error instanceof Stop;
  if (!isStop) {
    const name = isPlainObject(error) ? error.name : undefined;
    printLine(`check-trusted-trigger: unexpected ${name ?? "error"}; stopping`);
  }
  const fault = isStop ? error.fault : isFault(error);
  if (env.FAULT_REASON === "true" && fault) return FAULT_REASON;
  return isStop ? error.reason : "no-pr";
}

/** @param {NodeJS.ProcessEnv} env */
function readSwitchOutputs(env) {
  const { VERIFY_TRIGGER_SWITCH_NAME: name, VERIFY_TRIGGER_SWITCH_EXPECTED_VALUE: value } = env;
  if (name === undefined && value === undefined) return {};
  return { "switch-name": (name ?? "").trim(), "switch-expected-value": (value ?? "").trim() };
}

/** @param {Dependencies} [options] */
export async function main({
  env: rawEnv = process.env,
  github,
  sleep = defaultSleep,
  attemptTimeoutMs,
} = {}) {
  let env = rawEnv;
  let result;
  try {
    env = readOrStop("list-unreadable", () => resolveTrustedTriggerEnv(rawEnv));
    const { EVENT_PATH = "", GITHUB_TOKEN: token, GITHUB_API_URL } = env;
    /** @type {TriggerEvent} */
    const event = readOrStop("no-pr", () => JSON.parse(readFileSync(EVENT_PATH, "utf8")));
    /** @type {GitHub} */
    const client = github ?? createGitHub({ token, apiUrl: GITHUB_API_URL || undefined });
    let defaults = loadAutomationTriggerDefaults(rawEnv);
    if (Object.keys(defaults).length === 0) {
      defaults = await loadRemoteAutomationTriggerDefaults(env, event, client);
      if (Object.keys(defaults).length > 0) env = resolveTrustedTriggerEnv(rawEnv, defaults);
    }
    const appFieldName = resolveAppFieldName(rawEnv, defaults);
    const options = readTriggerOptions(env);
    const connection = { github: client, sleep, attemptTimeoutMs };
    result = await evaluateTrigger({ ...options, ...connection, event, appFieldName });
  } catch (error) {
    result = stopped(readStopReason(error, env));
  }
  const outputs = {
    ...result,
    ...readSwitchOutputs(env),
    traceparent: (env.VERIFY_TRIGGER_TRACEPARENT ?? "").trim(),
  };
  try {
    writeGithubOutputs(outputs, env.GITHUB_OUTPUT, {
      alwaysHeredoc: true,
      requireOutputPath: true,
    });
  } catch {
    printLine("check-trusted-trigger: could not write outputs; the lane stays stopped");
  }
  printLine(`check-trusted-trigger: proceed=${result.proceed} reason=${result.reason}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await main();
}
