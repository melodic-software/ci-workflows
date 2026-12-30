// @ts-check
import { isTrustedAutomationBotComment } from "#automation-core/code-hosting";
import {
  doesLabelRemovalStartReview,
  findBlockingPrLabel,
  PR_LABELS,
} from "#automation-core/work-tracking";

import { isTrustedAccount } from "../check-trusted-trigger/trusted-actors.mjs";

/** @import { Account, ActorIds, TriggerEvent, TriggerPull } from "../check-trusted-trigger/types.ts" */
/** @import { BotBranch, Stop, ReadAll } from "./types.ts" */
/** @import { PrLaneAction } from "#automation-core/work-tracking" */

export const STANDARDS_SYNC_STOP = "standards-sync-bot-pr";
export const SHA_RE = /^[0-9a-f]{40}$/u;

const RELEASE_BOT_LOGIN = "melodic-release[bot]";
const STANDARDS_SYNC_BOT_LOGIN = "melodic-standards-sync[bot]";
const PAGE_SIZE = 100;

/** @param {string} reason @returns {Stop} */
const stop = (reason) => ({ proceed: false, reason });

/** @param {TriggerPull} pr */
export function stopIfNotOpen(pr) {
  return pr.state === "open" ? null : stop("pull-request-not-open");
}

/** @param {TriggerPull} pr @param {PrLaneAction} [action] */
export function stopIfHeld(pr, action = "reviewOnPush") {
  const policy = findBlockingPrLabel(pr.labels, action);
  return policy ? stop(policy.stopReason) : null;
}

/** @param {TriggerEvent} params */
export function isHoldRelease({ label, sender }) {
  const labelName = String(label?.name ?? "")
    .trim()
    .toLowerCase();
  const isReleasedByReview =
    labelName === PR_LABELS.NEEDS_HUMAN && isTrustedAutomationBotComment({ user: sender });
  return doesLabelRemovalStartReview(labelName) && !isReleasedByReview;
}

/** @param {TriggerPull} pr @param {string} repository @param {string} repositoryId */
export function isSameRepository(pr, repository, repositoryId) {
  const sameRepoName = pr?.head?.repo?.full_name === repository;
  const sameRepoId = !repositoryId || String(pr?.head?.repo?.id ?? "") === String(repositoryId);
  return sameRepoName && sameRepoId;
}

/** @param {TriggerPull} pr @param {TriggerEvent} [payload] */
export function targetsDefaultBranch(pr, payload = {}) {
  const defaultBranch = String(
    payload.repository?.default_branch ?? pr.base?.repo?.default_branch ?? "",
  ).trim();
  return defaultBranch !== "" && String(pr.base?.ref ?? "").trim() === defaultBranch;
}

/** @param {TriggerPull} pr @param {Account} sender @param {ActorIds} trustedIds */
export function findUntrusted(pr, sender, trustedIds) {
  const author = { role: "author", id: pr.user?.id, association: pr.author_association };
  const accounts =
    sender?.id === author.id ? [author] : [author, { role: "sender", id: sender?.id }];
  return accounts.find((account) => !isTrustedAccount(account, trustedIds));
}

/** @param {BotBranch} params */
export function isReleaseBotPr({ senderLogin, authorLogin, headRef }) {
  return (
    senderLogin === RELEASE_BOT_LOGIN &&
    authorLogin === RELEASE_BOT_LOGIN &&
    headRef.startsWith("release/")
  );
}

/** @param {BotBranch} params */
export function isStandardsSyncBotPr({ senderLogin, authorLogin, headRef }) {
  return (
    senderLogin === STANDARDS_SYNC_BOT_LOGIN &&
    authorLogin === STANDARDS_SYNC_BOT_LOGIN &&
    headRef === "chore/standards-sync"
  );
}

/** @param {Pick<BotBranch, "authorLogin" | "headRef">} params */
export function isVersionBumpBotPr({ authorLogin, headRef }) {
  return authorLogin.endsWith("[bot]") && headRef.startsWith("version-bump/");
}

/** @type {ReadAll} */
export async function readAll(request, route) {
  const items = [];
  let page = [];
  do {
    const number = items.length / PAGE_SIZE + 1;
    const response = await request(`${route}?per_page=${PAGE_SIZE}&page=${number}`);
    page = await response.json();
    items.push(...page);
  } while (page.length === PAGE_SIZE);
  return items;
}
