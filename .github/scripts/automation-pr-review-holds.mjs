import fs from "node:fs";

import {
  findLatestTrustedStickyComment,
  isTrustedAutomationBotComment,
  listIssueComments,
} from "#automation-core/code-hosting";
import {
  formatStickyMarker,
  formatStickyMarkerMeta,
  listStickyMarkers,
  parseStickyCardMeta,
} from "#automation-core/presentation";

import { DEFAULT_LABEL as OUTSIDE_ACTOR_LABEL } from "../actions/label-outside-actor/flag.mjs";

const NEEDS_HUMAN_LABEL = "needs-human";
const NEEDS_SESSION_LABEL = "needs-session";
const REVIEW_HOLD_RECORD = "review-hold";
const PASS_VERDICT = "pass";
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

function findLabel(pr, labelName) {
  if (!Array.isArray(pr?.labels)) return null;
  for (const label of pr.labels) {
    const name = typeof label === "string" ? label : label?.name;
    if (typeof name === "string" && name.trim().toLowerCase() === labelName) {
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

function hasOnlyStaleAutomatedEscalations({ comments, headSha, labelEvent }) {
  const labeledAtMs = parseTimestampMs(labelEvent.created_at);
  if (!Number.isFinite(labeledAtMs)) {
    return false;
  }
  let staleCount = 0;
  let newestStaleCommentAtMs = Number.NEGATIVE_INFINITY;
  for (const comment of comments) {
    const tokens = extractEscalationTokensFromComment(comment);
    if (tokens === null) continue;
    if (tokens.length === 0 || tokens.some((token) => shaMatchesHead(token, headSha))) {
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

function readReviewHold(body) {
  return parseStickyCardMeta(body ?? "", REVIEW_HOLD_RECORD);
}

function namesHumanHold(comment) {
  return (
    isTrustedAutomationBotComment(comment) && String(comment.body ?? "").includes(NEEDS_HUMAN_LABEL)
  );
}

function isOwnSettledHold({ pr, comments, headSha, labelEvent, ownerReleased }) {
  const recordComment = findLatestTrustedStickyComment({
    comments,
    markers: [formatStickyMarker(REVIEW_HOLD_RECORD)],
  });
  const { sha = "", label_event: labelEventId } = readReviewHold(recordComment?.body);
  return (
    SHA_HEX_RE.test(sha) &&
    (ownerReleased || !shaMatchesHead(sha, headSha)) &&
    labelEventId === String(labelEvent.id) &&
    findLabel(pr, OUTSIDE_ACTOR_LABEL) === null &&
    !comments.some((comment) => comment !== recordComment && namesHumanHold(comment))
  );
}

export function withReviewHoldRecord({ body, previousBody, hold }) {
  const previous = readReviewHold(previousBody);
  const record = {
    sha: hold ? hold.sha : previous.sha,
    label_event: hold?.labelEventId || previous.label_event,
  };
  return record.label_event
    ? `${body}\n\n${formatStickyMarker(REVIEW_HOLD_RECORD)}\n${formatStickyMarkerMeta(REVIEW_HOLD_RECORD, record)}`
    : body;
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

function findLatestLabelEvent(events, labelName) {
  if (!Array.isArray(events)) return null;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (
      ev?.event === "labeled" &&
      String(ev?.label?.name || "")
        .trim()
        .toLowerCase() === labelName
    ) {
      return ev;
    }
  }
  return null;
}

async function findLatestAutomationLabelEvent({ github, repo, core, prNum, labelName }) {
  let events;
  try {
    events = await listIssueEvents({ github, repo, issueNumber: prNum });
  } catch (err) {
    core.warning?.(
      `Could not read issue events for #${prNum} to see who added the '${labelName}' label: ${err?.message || String(err)}`,
    );
    return null;
  }
  const latestEvent = findLatestLabelEvent(events, labelName);
  return latestEvent?.actor && isTrustedAutomationBotComment({ user: latestEvent.actor })
    ? latestEvent
    : null;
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

async function resolveLivePrForLabelCheck({ github, repo, core, prNum, livePr }) {
  if (livePr || typeof github?.rest?.pulls?.get !== "function") {
    return livePr;
  }
  try {
    return (
      await github.rest.pulls.get({
        ...repo,
        pull_number: prNum,
      })
    )?.data;
  } catch (err) {
    core.warning?.(
      `Could not read PR #${prNum} before checking its stale hold labels: ${err?.message || String(err)}`,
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

async function clearStaleHoldLabel({
  holdLabel,
  isStale,
  env,
  pr,
  headSha,
  loadedComments,
  ...target
}) {
  const labelName = findLabel(pr, holdLabel);
  if (!labelName) return;
  const labelEvent = await findLatestAutomationLabelEvent({ ...target, labelName: holdLabel });
  if (!labelEvent) return;
  const comments = await resolveCommentsForLabelCheck({
    ...target,
    env,
    loadedComments,
    labelName,
  });
  if (!Array.isArray(comments) || !isStale({ pr, comments, headSha, labelEvent })) return;
  await removeLabelBestEffort({ ...target, labelName, shortSha: headSha.slice(0, 7) });
}

function passedReviewsAndRiskCheck({ codeVerdict, securityVerdict, mergeRiskHold }) {
  return (
    codeVerdict === PASS_VERDICT &&
    securityVerdict === PASS_VERDICT &&
    typeof mergeRiskHold === "boolean" &&
    !mergeRiskHold
  );
}

export async function clearStaleHoldLabels({ livePr, env, loadedComments, reduced, ...target }) {
  const pr = await resolveLivePrForLabelCheck({ ...target, livePr });
  const headSha = String(env.HEAD_SHA || "")
    .trim()
    .toLowerCase();
  if (!isFreshOpenHead(pr, headSha)) return;
  const check = { ...target, env, pr, headSha, loadedComments };
  await clearStaleHoldLabel({
    ...check,
    holdLabel: NEEDS_SESSION_LABEL,
    isStale: hasOnlyStaleAutomatedEscalations,
  });
  if (!passedReviewsAndRiskCheck(reduced)) return;
  await clearStaleHoldLabel({
    ...check,
    holdLabel: NEEDS_HUMAN_LABEL,
    isStale: (state) =>
      isOwnSettledHold({ ...state, ownerReleased: Boolean(reduced.ownerReleased) }),
  });
}

export async function applyReviewHold({ headSha, livePr, ...target }) {
  const { github, repo, core, prNum } = target;
  const hold = { sha: headSha, labelEventId: "" };
  if (typeof github?.rest?.issues?.addLabels !== "function") return hold;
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
    return hold;
  }
  if (!livePr || findLabel(livePr, NEEDS_HUMAN_LABEL)) return hold;
  const labelEvent = await findLatestAutomationLabelEvent({
    ...target,
    labelName: NEEDS_HUMAN_LABEL,
  });
  return { ...hold, labelEventId: String(labelEvent?.id ?? "") };
}
