import fs from "node:fs";

import { isTrustedAutomationBotComment, listIssueComments } from "#automation-core/code-hosting";
import { listStickyMarkers } from "#automation-core/presentation";

const NEEDS_HUMAN_LABEL = "needs-human";
const NEEDS_SESSION_LABEL = "needs-session";
const UNBLOCK_NEEDS_SESSION_STATUSES = new Set(["needs-session", "escalate-max-rounds"]);
const ISSUE_EVENTS_PER_PAGE = 100;
const MAX_ISSUE_EVENT_PAGES = 10;
const LABEL_EVENT_GRACE_MS = 120_000;
const SHA_HEX_RE = /^[0-9a-f]{7,40}$/u;
const SHA_TOKEN_RE = /(?<![0-9a-f])[0-9a-f]{7,40}(?![0-9a-f])/giu;
const MERGE_QUEUE_ESCALATION_MARKER_RE =
  /<!--\s*merge-queue-escalation(?:\s*-->|\s+[^\s>\r\n][^>\r\n]*?-->)/iu;
const MERGE_QUEUE_FINGERPRINT_RE =
  /<!--\s*merge-queue-escalation-fingerprint[ \t]+([^\s>\r\n][^>\r\n]*?)-->/giu;

function findNeedsSessionLabel(pr) {
  if (!Array.isArray(pr?.labels)) return null;
  for (const label of pr.labels) {
    const name = typeof label === "string" ? label : label?.name;
    if (typeof name === "string" && name.trim().toLowerCase() === NEEDS_SESSION_LABEL) {
      return name;
    }
  }
  return null;
}

function extractShaTokens(rawValue) {
  if (typeof rawValue !== "string" || rawValue.trim() === "") return [];
  const matches = rawValue.match(SHA_TOKEN_RE);
  return matches ? matches.map((token) => token.toLowerCase()) : [];
}

function shaMatchesHead(candidate, headSha) {
  return headSha.startsWith(candidate) || candidate.startsWith(headSha);
}

function hasEscalatingUnblockStatus(unblockMarkers) {
  return unblockMarkers.some((marker) =>
    UNBLOCK_NEEDS_SESSION_STATUSES.has(
      String(marker.meta.status || "")
        .trim()
        .toLowerCase(),
    ),
  );
}

function extractEscalationTokensFromComment(comment) {
  if (!isTrustedAutomationBotComment(comment) || typeof comment.body !== "string") {
    return null;
  }
  const body = comment.body;
  const unblockMarkers = listStickyMarkers(body, "unblock-pull-request");
  const isUnblockEscalation = hasEscalatingUnblockStatus(unblockMarkers);
  const isMergeQueueEscalation = MERGE_QUEUE_ESCALATION_MARKER_RE.test(body);
  if (!isUnblockEscalation && !isMergeQueueEscalation) {
    return null;
  }
  const tokens = [];
  if (isUnblockEscalation) {
    for (const marker of unblockMarkers) {
      tokens.push(...extractShaTokens(marker.meta.sha));
    }
  }
  if (isMergeQueueEscalation) {
    for (const match of body.matchAll(MERGE_QUEUE_FINGERPRINT_RE)) {
      tokens.push(...extractShaTokens(match[1]));
    }
  }
  return tokens;
}

function parseTimestampMs(value) {
  if (typeof value !== "string" || value.trim() === "") return Number.NaN;
  return Date.parse(value);
}

function commentTimestampMs(comment) {
  return parseTimestampMs(comment?.updated_at || comment?.created_at);
}

function hasOnlyStaleAutomatedEscalations(comments, normalizedHeadSha, labeledAtMs) {
  if (!Array.isArray(comments) || !Number.isFinite(labeledAtMs)) {
    return false;
  }
  let staleCount = 0;
  let newestStaleCommentAtMs = Number.NEGATIVE_INFINITY;
  for (const comment of comments) {
    const tokens = extractEscalationTokensFromComment(comment);
    if (tokens === null) continue;
    if (tokens.length === 0 || tokens.some((token) => shaMatchesHead(token, normalizedHeadSha))) {
      return false;
    }
    staleCount += 1;
    const commentMs = commentTimestampMs(comment);
    if (Number.isFinite(commentMs) && commentMs > newestStaleCommentAtMs) {
      newestStaleCommentAtMs = commentMs;
    }
  }
  return (
    staleCount > 0 &&
    Number.isFinite(newestStaleCommentAtMs) &&
    labeledAtMs <= newestStaleCommentAtMs + LABEL_EVENT_GRACE_MS
  );
}

function isHttp404(error) {
  return error?.status === 404 || error?.response?.status === 404;
}

async function listIssueEvents({ github, repo, issueNumber }) {
  if (typeof github?.rest?.issues?.listEvents !== "function") {
    return null;
  }
  if (typeof github.paginate === "function") {
    const paged = await github.paginate(github.rest.issues.listEvents, {
      ...repo,
      issue_number: issueNumber,
      per_page: ISSUE_EVENTS_PER_PAGE,
    });
    return Array.isArray(paged) ? paged : null;
  }
  const collected = [];
  for (let page = 1; page <= MAX_ISSUE_EVENT_PAGES; page += 1) {
    const res = await github.rest.issues.listEvents({
      ...repo,
      issue_number: issueNumber,
      per_page: ISSUE_EVENTS_PER_PAGE,
      page,
    });
    const batch = Array.isArray(res?.data) ? res.data : [];
    collected.push(...batch);
    if (batch.length < ISSUE_EVENTS_PER_PAGE) return collected;
  }
  return null;
}

function findLatestNeedsSessionLabelEvent(events) {
  if (!Array.isArray(events)) return null;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (
      ev?.event === "labeled" &&
      String(ev?.label?.name || "")
        .trim()
        .toLowerCase() === NEEDS_SESSION_LABEL
    ) {
      return ev;
    }
  }
  return null;
}

async function resolveTrustedLabelEventTimestamp({ github, repo, core, prNum, labelName }) {
  let events;
  try {
    events = await listIssueEvents({ github, repo, issueNumber: prNum });
  } catch (err) {
    core.warning?.(
      `Could not read issue events for #${prNum} before checking stale '${labelName}' label: ${err?.message || String(err)}`,
    );
    return Number.NaN;
  }
  const latestEvent = findLatestNeedsSessionLabelEvent(events);
  if (!latestEvent?.actor || !isTrustedAutomationBotComment({ user: latestEvent.actor })) {
    return Number.NaN;
  }
  return parseTimestampMs(latestEvent.created_at);
}

async function loadCommentsForLabelCheck({ github, repo, prNum, env, loadedComments }) {
  if (Array.isArray(loadedComments)) return loadedComments;
  if (env.COMMENTS_FILE && fs.existsSync(env.COMMENTS_FILE)) {
    return JSON.parse(fs.readFileSync(env.COMMENTS_FILE, "utf8"));
  }
  if (
    typeof github?.paginate !== "function" &&
    typeof github?.rest?.issues?.listComments !== "function"
  ) {
    return null;
  }
  return listIssueComments({ github, repo, issueNumber: prNum });
}

async function resolveCommentsForLabelCheck({
  github,
  repo,
  core,
  prNum,
  env,
  loadedComments,
  labelName,
}) {
  try {
    return await loadCommentsForLabelCheck({
      github,
      repo,
      prNum,
      env,
      loadedComments,
    });
  } catch (err) {
    core.warning?.(
      `Could not read comments for #${prNum} before checking stale '${labelName}' label: ${err?.message || String(err)}`,
    );
    return null;
  }
}

async function removeLabelBestEffort({ github, repo, core, prNum, labelName, shortSha }) {
  if (typeof github?.rest?.issues?.removeLabel !== "function") return;
  try {
    await github.rest.issues.removeLabel({
      ...repo,
      issue_number: prNum,
      name: labelName,
    });
    core.info?.(
      `Cleared stale '${labelName}' label on #${prNum} after passing review on ${shortSha}.`,
    );
  } catch (err) {
    if (isHttp404(err)) return;
    core.warning?.(
      `Could not clear stale '${labelName}' label on #${prNum}: ${err?.message || String(err)}`,
    );
  }
}

async function resolveLivePrForLabelCheck({ github, context, core, prNum, livePr }) {
  if (livePr || typeof github?.rest?.pulls?.get !== "function") {
    return livePr;
  }
  try {
    return (
      await github.rest.pulls.get({
        ...context.repo,
        pull_number: prNum,
      })
    )?.data;
  } catch (err) {
    core.warning?.(
      `Could not read PR #${prNum} before checking stale '${NEEDS_SESSION_LABEL}' label: ${err?.message || String(err)}`,
    );
    return null;
  }
}

function isFreshOpenHead(pr, normalizedHeadSha) {
  const liveHeadSha = String(pr?.head?.sha || "")
    .trim()
    .toLowerCase();
  return (
    pr?.state === "open" &&
    !pr?.merged &&
    SHA_HEX_RE.test(normalizedHeadSha) &&
    liveHeadSha === normalizedHeadSha
  );
}

export async function clearStaleNeedsSessionLabel({
  github,
  context,
  core,
  env,
  prNum,
  livePr,
  loadedComments,
}) {
  const pr = await resolveLivePrForLabelCheck({
    github,
    context,
    core,
    prNum,
    livePr,
  });
  const needsSessionLabel = findNeedsSessionLabel(pr);
  if (!needsSessionLabel) return;

  const normalizedHeadSha = String(env.HEAD_SHA || "")
    .trim()
    .toLowerCase();
  if (!isFreshOpenHead(pr, normalizedHeadSha)) return;

  const labeledAtMs = await resolveTrustedLabelEventTimestamp({
    github,
    repo: context.repo,
    core,
    prNum,
    labelName: needsSessionLabel,
  });
  if (!Number.isFinite(labeledAtMs)) return;

  const comments = await resolveCommentsForLabelCheck({
    github,
    repo: context.repo,
    core,
    prNum,
    env,
    loadedComments,
    labelName: needsSessionLabel,
  });
  if (!hasOnlyStaleAutomatedEscalations(comments, normalizedHeadSha, labeledAtMs)) {
    return;
  }
  await removeLabelBestEffort({
    github,
    repo: context.repo,
    core,
    prNum,
    labelName: needsSessionLabel,
    shortSha: normalizedHeadSha.slice(0, 7),
  });
}

export async function applyNeedsHumanHoldLabel({ github, repo, core, prNum }) {
  if (typeof github?.rest?.issues?.addLabels !== "function") return;
  try {
    await github.rest.issues.addLabels({
      ...repo,
      issue_number: prNum,
      labels: [NEEDS_HUMAN_LABEL],
    });
    core.info?.(`Applied '${NEEDS_HUMAN_LABEL}' hold label on #${prNum}.`);
  } catch (err) {
    core.warning?.(
      `Could not apply '${NEEDS_HUMAN_LABEL}' label on #${prNum}: ${err?.message || String(err)}`,
    );
  }
}
