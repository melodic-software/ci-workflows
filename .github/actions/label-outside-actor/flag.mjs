#!/usr/bin/env node
import { readFileSync } from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { findApprovalDemand, formatApprovalDemand } from "#automation-core/code-hosting";

import { findDemandEnvironment } from "../../scripts/find-demand-environment.mjs";
import { isTrustedAccount, readTrustedList } from "../check-trusted-trigger/trusted-actors.mjs";

export const ACTIONS_BOT_ID = 41898282;
export const DEFAULT_LABEL = "security: outside-actor";
export const DEFAULT_NEEDS_HUMAN = "needs-human";
export const MARKER = "<!-- security-outside-actor";

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/u;
const ACTION = /^[a-z_]{1,32}$/u;
const SENDER_ACTIONS = new Set(["edited", "synchronize", "reopened"]);

const KINDS = {
  issues: "issue",
  issue_comment: "comment",
  pull_request_review: "pull request review",
  pull_request_review_comment: "pull request review comment",
  pull_request_target: "pull request",
};

const isPull = (payload) => Boolean(payload.pull_request ?? payload.issue?.pull_request);

const itemNumber = (payload) => {
  const number = payload.issue?.number ?? payload.pull_request?.number;
  return Number.isInteger(number) && number >= 1 ? number : null;
};

const idOf = (user) => (Number.isInteger(user?.id) ? user.id : null);
const loginOf = (user) =>
  typeof user?.login === "string" && LOGIN.test(user.login) ? user.login : null;
const who = (actor) =>
  actor.login ? `\`${actor.login}\`` : "an account whose login could not be read";

function eventSubject(payload) {
  const content = payload.comment ?? payload.review ?? payload.pull_request ?? payload.issue ?? {};
  const sender = payload.sender ?? {};
  const bySender =
    SENDER_ACTIONS.has(payload.action) &&
    Number.isInteger(sender.id) &&
    sender.id !== content.user?.id;
  return { content, sender, bySender };
}

export function shouldProcessEvent(eventName, payload, repository, labelName = DEFAULT_LABEL) {
  if (!payload || !Object.hasOwn(KINDS, eventName)) return false;
  if (payload.action === "unlabeled") {
    return payload.label?.name === labelName;
  }
  const { content, sender, bySender } = eventSubject(payload);
  const isForkPr =
    eventName === "pull_request_target" &&
    payload.pull_request?.head?.repo?.full_name !== repository;
  if (sender.type === "Bot" && !isForkPr) {
    return false;
  }
  if (bySender) return true;
  return !isTrustedAccount({ association: content.author_association }, new Set());
}

export function readEvent(eventName, payload) {
  const number = itemNumber(payload);
  if (number === null || !Object.hasOwn(KINDS, eventName)) {
    return null;
  }
  const { content, sender, bySender } = eventSubject(payload);
  const user = (bySender ? sender : content.user) ?? {};
  return {
    number,
    pull: isPull(payload),
    kind: ACTION.test(payload.action ?? "")
      ? `${KINDS[eventName]} ${payload.action}`
      : KINDS[eventName],
    bySender,
    association: bySender ? undefined : content.author_association,
    id: idOf(user),
    login: loginOf(user),
  };
}

export const markerFor = (author) => `${MARKER} actor=${author.id ?? "unknown"} -->`;

export function commentBody(author) {
  const fault = author.bySender
    ? "is not on the trusted-actor list; a member who acts on another person's item must be on it"
    : "is neither an organization member nor on the trusted-actor list";
  return [
    markerFor(author),
    `**Outside actor.** ${who(author)} (id ${author.id ?? "unknown"}) wrote here (event: ${author.kind}) and ${fault}.`,
    "",
    "A person reviews this before any lane acts on it. Their text is not quoted here.",
  ].join("\n");
}

export const isOwnMarker = (comment, marker) =>
  comment?.user?.id === ACTIONS_BOT_ID &&
  comment?.user?.type === "Bot" &&
  String(comment.body ?? "").startsWith(marker);

export function readRemoval(payload) {
  const number = itemNumber(payload);
  if (number === null) return null;
  const sender = payload.sender ?? {};
  return {
    number,
    pull: isPull(payload),
    label: payload.label?.name,
    id: idOf(sender),
    login: loginOf(sender),
    bot: sender.type !== "User",
  };
}

export const mayRemove = (remover, humans) => !remover.bot && humans.has(remover.id);

export const removalMarkerFor = (remover) => `${MARKER} removed-by=${remover.id ?? "unknown"} -->`;

export function removalBody(remover, labelName, needsHumanLabel, environment = "") {
  const [heading, result] = environment
    ? ["Outside-actor label removed.", "a person must approve the pull request"]
    : ["Outside-actor label restored.", `it and \`${needsHumanLabel}\` are back`];
  return [
    removalMarkerFor(remover),
    `**${heading}** ${who(remover)} (id ${remover.id ?? "unknown"}) removed \`${labelName}\` and is not a person on the trusted-actor list, so ${result}.`,
    ...(environment ? [] : ["", "Only a person on the trusted-actor list removes it."]),
  ].join("\n");
}

function createGitHub({ token, apiUrl = "https://api.github.com" }) {
  return async (method, apiPath, body) => {
    const hasBody = body !== undefined;
    const response = await fetch(`${apiUrl}${apiPath}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
        ...(hasBody && { "content-type": "application/json" }),
      },
      ...(hasBody && { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      throw Object.assign(new Error(`${method} ${apiPath}: status ${response.status}`), {
        status: response.status,
      });
    }
    if (response.status === 204) return null;
    return response.json();
  };
}

async function paginate(github, apiPath) {
  const items = [];
  for (let page = 1; page <= 10; page += 1) {
    const sep = apiPath.includes("?") ? "&" : "?";
    const batch = await github("GET", `${apiPath}${sep}per_page=100&page=${page}`);
    if (!Array.isArray(batch)) break;
    items.push(...batch);
    if (batch.length < 100) break;
  }
  return items;
}

async function commentOnce({ github, base, marker, body, environment }, { seen, posted }) {
  const comments = await paginate(github, `${base}/comments`);
  const isSeen = comments.some(
    (comment) =>
      isOwnMarker(comment, marker) && (!environment || findApprovalDemand([comment]) !== undefined),
  );
  if (isSeen) return seen;
  const demand = environment ? `\n\n${formatApprovalDemand("outside-actor", environment)}` : "";
  await github("POST", `${base}/comments`, { body: `${body}${demand}` });
  return posted;
}

async function findItemEnvironment(item, { github, repository, token, log, isStatusRequired }) {
  if (!item.pull) return "";
  const get = (route) => github("GET", route);
  return findDemandEnvironment({
    get,
    readPull: () => get(`/repos/${repository}/pulls/${item.number}`),
    repository,
    token,
    warn: (message) => log(`::warning::security-outside-actor: ${message}`),
    ...(isStatusRequired && { isStatusRequired }),
  });
}

async function writeFlag(context, item, { marker, bodyFor, seen, posted, what }) {
  const { github, repository, labelName, needsHumanLabel } = context;
  const base = `/repos/${repository}/issues/${item.number}`;
  const environment = await findItemEnvironment(item, context);
  const labels = item.pull ? [labelName, needsHumanLabel] : [labelName];
  const body = bodyFor(environment);
  const results = await Promise.allSettled([
    commentOnce({ github, base, marker, body, environment }, { seen, posted }),
    environment ? undefined : github("POST", `${base}/labels`, { labels }),
  ]);
  const failed = results.filter((result) => result.status === "rejected");
  if (failed.length > 0) {
    throw new Error(
      `${what} failed: ${failed.map((r) => r.reason?.message ?? r.reason).join("; ")}`,
    );
  }
  return results[0].value;
}

function requireItem(item) {
  if (!item) {
    throw new Error("the event names no issue or pull request this workflow handles");
  }
}

async function restoreLabel(context, remover, humans) {
  requireItem(remover);
  const { labelName, needsHumanLabel, log } = context;
  if (mayRemove(remover, humans)) {
    log(
      `security-outside-actor: #${remover.number} listed person id ${remover.id} removed ${labelName}; nothing changed`,
    );
    return;
  }
  const outcome = await writeFlag(context, remover, {
    marker: removalMarkerFor(remover),
    bodyFor: (environment) => removalBody(remover, labelName, needsHumanLabel, environment),
    seen: "restored",
    posted: "restored and commented",
    what: `restoring ${labelName} on #${remover.number}`,
  });
  log(
    `::warning::security-outside-actor: #${remover.number} id ${remover.id ?? "unknown"} is not a listed person; ${labelName} ${outcome}`,
  );
}

async function flagAuthor(context, author, trustedIds) {
  requireItem(author);
  const { log } = context;
  if (isTrustedAccount(author, trustedIds)) {
    log(
      `security-outside-actor: #${author.number} author id ${author.id} is trusted; nothing changed`,
    );
    return;
  }
  const outcome = await writeFlag(context, author, {
    marker: markerFor(author),
    bodyFor: () => commentBody(author),
    seen: "labeled",
    posted: "commented",
    what: `flagging #${author.number}`,
  });
  log(
    `::warning::security-outside-actor: #${author.number} outside actor id ${author.id ?? "unknown"} ${outcome}`,
  );
}

export async function main({
  env = process.env,
  github,
  isStatusRequired,
  log = (msg) => process.stdout.write(`${msg}\n`),
} = {}) {
  try {
    const labelName = env.OUTSIDE_ACTOR_LABEL || DEFAULT_LABEL;
    const needsHumanLabel = env.NEEDS_HUMAN_LABEL || DEFAULT_NEEDS_HUMAN;
    if (!REPOSITORY.test(env.GITHUB_REPOSITORY ?? "")) {
      throw new Error("GITHUB_REPOSITORY is malformed");
    }
    const payload = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
    if (!shouldProcessEvent(env.GITHUB_EVENT_NAME, payload, env.GITHUB_REPOSITORY, labelName)) {
      log(
        "security-outside-actor: event does not require outside-actor processing; nothing changed",
      );
      return 0;
    }

    const client =
      github ?? createGitHub({ token: env.GITHUB_TOKEN, apiUrl: env.GITHUB_API_URL || undefined });
    const trusted = readTrustedList(env, (message) =>
      log(`::warning::security-outside-actor: ${message}`),
    );
    const context = {
      github: client,
      repository: env.GITHUB_REPOSITORY,
      token: env.GITHUB_TOKEN,
      isStatusRequired,
      labelName,
      needsHumanLabel,
      log,
    };
    if (payload.action === "unlabeled") {
      await restoreLabel(context, readRemoval(payload), trusted.humans);
    } else {
      await flagAuthor(context, readEvent(env.GITHUB_EVENT_NAME, payload), trusted.ids);
    }
    return 0;
  } catch (error) {
    log(`::error::security-outside-actor: ${error.message}`);
    return 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = await main();
}
