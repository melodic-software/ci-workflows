import { isTrustedAccount } from "../check-trusted-trigger/trusted-actors.mjs";

export const HOLD_LABEL = "do-not-merge";
export const NEEDS_HUMAN_LABEL = "needs-human";
export const RELEASE_HOLD_LABELS = Object.freeze([HOLD_LABEL, NEEDS_HUMAN_LABEL]);
export const STANDARDS_SYNC_STOP = "standards-sync-bot-pr";
export const SHA_RE = /^[0-9a-f]{40}$/u;
const OWNER_RELEASE_COMMENT_RE =
  /(?:(?:^|\n)\s*\/release-hold\s+[0-9a-f]{7,40}(?:\s|$)|<!--\s*owner-risk-release\s+sha=[0-9a-f]{40}\s*-->)/iu;

const RELEASE_BOT_LOGIN = "melodic-release[bot]";
const STANDARDS_SYNC_BOT_LOGIN = "melodic-standards-sync[bot]";
const PAGE_SIZE = 100;

export function hasHoldLabel(labels) {
  if (!Array.isArray(labels)) return false;
  return labels.some((label) => String(label?.name ?? "").toLowerCase() === HOLD_LABEL);
}

export function isReleaseHoldLabel(labelName) {
  const normalized = String(labelName ?? "")
    .trim()
    .toLowerCase();
  return RELEASE_HOLD_LABELS.includes(normalized);
}

export function isOwnerReleaseCommentBody(body) {
  return typeof body === "string" && OWNER_RELEASE_COMMENT_RE.test(body);
}

export function isSameRepository(pr, repository, repositoryId) {
  const sameRepoName = pr?.head?.repo?.full_name === repository;
  const sameRepoId = !repositoryId || String(pr?.head?.repo?.id ?? "") === String(repositoryId);
  return sameRepoName && sameRepoId;
}

export function targetsDefaultBranch(pr, payload = {}) {
  const defaultBranch = String(
    payload.repository?.default_branch ?? pr.base?.repo?.default_branch ?? "",
  ).trim();
  return defaultBranch !== "" && String(pr.base?.ref ?? "").trim() === defaultBranch;
}

export function findUntrusted(pr, sender, trustedIds) {
  const author = {
    role: "author",
    id: pr.user?.id,
    association: pr.author_association,
  };
  const accounts =
    sender?.id === author.id ? [author] : [author, { role: "sender", id: sender?.id }];
  return accounts.find((account) => !isTrustedAccount(account, trustedIds));
}

export function isReleaseBotPr({ senderLogin, authorLogin, headRef }) {
  return (
    senderLogin === RELEASE_BOT_LOGIN &&
    authorLogin === RELEASE_BOT_LOGIN &&
    headRef.startsWith("release/")
  );
}

export function isStandardsSyncBotPr({ senderLogin, authorLogin, headRef }) {
  return (
    senderLogin === STANDARDS_SYNC_BOT_LOGIN &&
    authorLogin === STANDARDS_SYNC_BOT_LOGIN &&
    headRef === "chore/standards-sync"
  );
}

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
