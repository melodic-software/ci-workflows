import {
  findLatestTrustedStickyComment,
  isTrustedAutomationBotComment,
} from "#automation-core/code-hosting";
import {
  formatStickyMarker,
  formatStickyMarkerMeta,
  listStickyMarkers,
  parseStickyCardMeta,
} from "#automation-core/presentation";
import { describeOutage, NOT_REVIEWED } from "#automation-core/types";

import {
  DEFAULT_NEEDS_HUMAN as NEEDS_HUMAN_LABEL,
  DEFAULT_LABEL as OUTSIDE_ACTOR_LABEL,
  MARKER as OUTSIDE_ACTOR_MARKER,
} from "../actions/label-outside-actor/flag.mjs";
import {
  findLabel,
  findLatestAutomationLabelEvent,
  removeLabelBestEffort,
  resolveCommentsForLabelCheck,
  resolveLivePrForLabelCheck,
} from "./automation-pr-review-label-state.mjs";

export const TRUSTED_VERDICT_MARKERS = ["<!-- automation-review-pull-request -->"];
const NEEDS_SESSION_LABEL = "needs-session";
const REVIEW_HOLD_RECORD = "review-hold";
const PASS_VERDICT = "pass";
const UNBLOCK_NEEDS_SESSION_STATUSES = new Set(["needs-session", "escalate-max-rounds"]);
const LABEL_EVENT_GRACE_MS = 120_000;
const SHA_HEX_RE = /^[0-9a-f]{7,40}$/u;
const SHA_TOKEN_RE = /(?<![0-9a-f])[0-9a-f]{7,40}(?![0-9a-f])/giu;
const MERGE_QUEUE_ESCALATION_MARKER_RE =
  /<!--\s*merge-queue-escalation(?:\s*-->|\s+[^\s>\r\n][^>\r\n]*?-->)/iu;
const MERGE_QUEUE_FINGERPRINT_RE =
  /<!--\s*merge-queue-escalation-fingerprint[ \t]+([^\s>\r\n][^>\r\n]*?)-->/giu;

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
  if (!Array.isArray(comments) || !Number.isFinite(labeledAtMs)) {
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

function asksForHuman(comment) {
  const body = String(comment.body ?? "");
  return (
    isTrustedAutomationBotComment(comment) &&
    [NEEDS_HUMAN_LABEL, OUTSIDE_ACTOR_MARKER].some((text) => body.includes(text))
  );
}

function isOwnSettledHold({ pr, comments, headSha, labelEvent, ownerReleased }) {
  const verdictComment = findLatestTrustedStickyComment({
    comments,
    markers: TRUSTED_VERDICT_MARKERS,
  });
  const { sha = "", label_event: labelEventId } = readReviewHold(verdictComment?.body);
  return (
    SHA_HEX_RE.test(sha) &&
    (ownerReleased || !shaMatchesHead(sha, headSha)) &&
    labelEventId === String(labelEvent.id) &&
    findLabel(pr, OUTSIDE_ACTOR_LABEL) === null &&
    !comments.some((comment) => comment !== verdictComment && asksForHuman(comment))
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

export function isFreshOpenHead(pr, normalizedHeadSha) {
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

async function clearStaleNeedsSessionLabel({ env, pr, headSha, loadedComments, ...target }) {
  const labelName = findLabel(pr, NEEDS_SESSION_LABEL);
  if (!labelName) return;
  const labelEvent = await findLatestAutomationLabelEvent({
    ...target,
    labelName: NEEDS_SESSION_LABEL,
  });
  if (!labelEvent) return;
  const comments = await resolveCommentsForLabelCheck({
    ...target,
    env,
    loadedComments,
    labelName,
  });
  if (!hasOnlyStaleAutomatedEscalations({ comments, headSha, labelEvent })) return;
  await removeLabelBestEffort({ ...target, labelName, shortSha: headSha.slice(0, 7) });
}

async function readLiveHold(target) {
  const labelName = NEEDS_HUMAN_LABEL;
  const labelEvent = await findLatestAutomationLabelEvent({ ...target, labelName });
  const comments = await resolveCommentsForLabelCheck({ ...target, env: {}, labelName });
  const pr = await resolveLivePrForLabelCheck(target);
  return { labelEvent, comments, pr };
}

async function releaseOwnHold({ headSha, ownerReleased, ...target }) {
  const { labelEvent, comments, pr } = await readLiveHold(target);
  const labelName = findLabel(pr, NEEDS_HUMAN_LABEL);
  const isReleasable =
    labelName &&
    labelEvent &&
    Array.isArray(comments) &&
    isFreshOpenHead(pr, headSha) &&
    isOwnSettledHold({ pr, comments, headSha, labelEvent, ownerReleased });
  if (isReleasable) {
    await removeLabelBestEffort({ ...target, labelName, shortSha: headSha.slice(0, 7) });
    return;
  }
  target.core.info?.(
    `Kept '${NEEDS_HUMAN_LABEL}' on #${target.prNum}: it is not certain that only this review asked for it and that ${headSha.slice(0, 7)} is still the head.`,
  );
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
  await clearStaleNeedsSessionLabel({ ...target, env, pr, headSha, loadedComments });
  if (!findLabel(pr, NEEDS_HUMAN_LABEL) || !passedReviewsAndRiskCheck(reduced)) return;
  await releaseOwnHold({ ...target, headSha, ownerReleased: Boolean(reduced.ownerReleased) });
}

export const PIPELINE_OUTCOME = Object.freeze({
  PASS: "pass",
  WAITING: "waiting",
  HOLD: "hold",
  FAIL: "fail",
});
const STAGE_STATUSES = new Set(Object.values(PIPELINE_OUTCOME));
export const NO_REVIEW_HOLD = Object.freeze({ hold: null, holdError: "" });

export function formatProvenanceSuffix(provenance) {
  return provenance ? `, provenance: ${provenance}` : "";
}

export function resolveReviewStageStatus(outcome) {
  return STAGE_STATUSES.has(outcome) ? outcome : PIPELINE_OUTCOME.FAIL;
}

async function tryApplyReviewHold(target) {
  try {
    return { hold: await applyReviewHold(target), holdError: "" };
  } catch (error) {
    return { hold: { sha: target.headSha, labelEventId: "" }, holdError: error.message };
  }
}

export async function holdForPerson(target, { env, reduced }) {
  if (reduced.pipelineOutcome === PIPELINE_OUTCOME.WAITING) {
    const needsApproval = reduced.waiting?.needsApproval !== false;
    target.core.setOutput("needs-approval", String(needsApproval));
    if (env.APPROVAL_ENVIRONMENT) {
      target.core.setOutput("approval-environment", env.APPROVAL_ENVIRONMENT);
    }
    return NO_REVIEW_HOLD;
  }
  if (!reduced.mergeRiskHold) return NO_REVIEW_HOLD;
  const waitsForApprovingReview = env.APPROVING_REVIEW === "true";
  if (!env.APPROVAL_ENVIRONMENT && !waitsForApprovingReview) {
    return tryApplyReviewHold({ ...target, headSha: env.HEAD_SHA });
  }
  if (reduced.pipelineOutcome === PIPELINE_OUTCOME.FAIL) return NO_REVIEW_HOLD;
  if (reduced.releaseOffered && waitsForApprovingReview) {
    target.core.setOutput("approving-review", "true");
  } else if (reduced.releaseOffered) {
    target.core.setOutput("approval-environment", env.APPROVAL_ENVIRONMENT);
  }
  return { hold: { sha: env.HEAD_SHA, labelEventId: "" }, holdError: "" };
}

export function reportVerdictStop({ core, prNum, hold, holdError, isStatusRequired, ...verdict }) {
  const { outcome, reasons, holdReasons, waiting } = verdict;
  if (outcome === PIPELINE_OUTCOME.WAITING) {
    const outage = `Review Pull Request, #${prNum}: ${NOT_REVIEWED}, ${describeOutage(waiting)}`;
    if (isStatusRequired || !waiting.needsApproval) core.notice(outage);
    else {
      core.setFailed(
        `${outage}. This change is security-sensitive, and it is not confirmed that this branch requires the status 'Pull Request Review'. Wait for the security review, which starts again after the reset, or ask the owner.`,
      );
    }
    return;
  }
  if (outcome === PIPELINE_OUTCOME.HOLD && hold && !holdError) {
    core.notice?.(`Review Pull Request holds #${prNum}: ${holdReasons.join("; ")}`);
    return;
  }
  const stopReasons = [...(reasons.length > 0 ? reasons : holdReasons), holdError].filter(Boolean);
  core.setFailed(
    `Review Pull Request stopped (${outcome}): ${stopReasons.join("; ") || "fail-closed policy gate"}`,
  );
}

export async function applyReviewHold({ headSha, livePr, ...target }) {
  const { github, repo, core, prNum } = target;
  const hold = { sha: headSha, labelEventId: "" };
  try {
    await github.rest.issues.addLabels({
      ...repo,
      issue_number: prNum,
      labels: [NEEDS_HUMAN_LABEL],
    });
  } catch (error) {
    throw new Error(
      `Could not add the '${NEEDS_HUMAN_LABEL}' label to #${prNum}: ${error?.message || String(error)}. Fix: add the label by hand, or give the lane token issues: write and run the review again.`,
      { cause: error },
    );
  }
  core.info?.(`Applied '${NEEDS_HUMAN_LABEL}' hold label on #${prNum}.`);
  if (!livePr || findLabel(livePr, NEEDS_HUMAN_LABEL)) return hold;
  const labelEvent = await findLatestAutomationLabelEvent({
    ...target,
    labelName: NEEDS_HUMAN_LABEL,
  });
  return { ...hold, labelEventId: String(labelEvent?.id ?? "") };
}
