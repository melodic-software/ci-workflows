import fs from "node:fs";
import process from "node:process";

import { latestBaseChange } from "#actions/run-automation-core/commands/codex-base-change.ts";
import { isTrustedCodexCommentAuthor } from "#automation-core/capabilities/pull-request-review";
import {
  CODEX_BOT_USER_ID,
  findLatestTrustedStickyComment,
  listIssueComments,
} from "#automation-core/code-hosting";
import { sha256Hex } from "#automation-core/runtime";

import { asksOwner } from "../actions/_review-verdict/pass-file.mjs";
import { parseVerdictComment } from "../actions/_review-verdict/verdict-schema.mjs";
import { TRUSTED_VERDICT_MARKERS } from "./automation-pr-review-holds.mjs";

const HOLD_RECORD =
  /\n\n<!-- automation-review-hold -->\n<!-- automation-review-hold:v1 sha=[0-9a-f]{40} label_event=\d+ -->$/u;

function findLatestHoldForSha(comments, headSha) {
  const comment = findLatestTrustedStickyComment({ comments, markers: TRUSTED_VERDICT_MARKERS });
  const body = String(comment?.body ?? "").replaceAll("\r\n", "\n");
  const { meta } = parseVerdictComment(body) ?? {};
  if (!headSha || meta?.sha !== headSha.toLowerCase() || meta.outcome !== "hold") return null;
  const iso = comment.updated_at || comment.created_at;
  if (!Number.isFinite(Date.parse(iso))) return null;
  return {
    iso,
    review: asksOwner(meta.code, meta.security) ? meta.review : undefined,
    commentDigest: sha256Hex(body.replace(HOLD_RECORD, "")),
  };
}

async function listPullRequestReviews(github, repo, pullNumber) {
  if (typeof github.paginate === "function") {
    const paged = await github.paginate(github.rest.pulls.listReviews, {
      ...repo,
      pull_number: pullNumber,
      per_page: 100,
    });
    return Array.isArray(paged) ? paged : [];
  }
  const res = await github.rest.pulls.listReviews({
    ...repo,
    pull_number: pullNumber,
    per_page: 100,
  });
  return Array.isArray(res?.data) ? res.data : [];
}

async function listIssueEvents(github, repo, pullNumber) {
  if (typeof github?.rest?.issues?.listEvents !== "function") return [];
  if (typeof github.paginate === "function") {
    const paged = await github.paginate(github.rest.issues.listEvents, {
      ...repo,
      issue_number: pullNumber,
      per_page: 100,
    });
    return Array.isArray(paged) ? paged : [];
  }
  const res = await github.rest.issues.listEvents({
    ...repo,
    issue_number: pullNumber,
    per_page: 100,
  });
  return Array.isArray(res?.data) ? res.data : [];
}

function findLatestNeedsHumanLabelTimestamp(events) {
  let latestMs = -1;
  let latestIso;
  for (const event of events) {
    if (event?.event !== "labeled") continue;
    const labelName = String(event?.label?.name ?? "")
      .trim()
      .toLowerCase();
    if (labelName !== "needs-human") continue;
    const iso = typeof event.created_at === "string" ? event.created_at : "";
    const ms = Date.parse(iso);
    if (Number.isFinite(ms) && ms >= latestMs) {
      latestMs = ms;
      latestIso = iso;
    }
  }
  return latestIso;
}

function pickLatestIsoTimestamp(a, b) {
  const msA = typeof a === "string" ? Date.parse(a) : Number.NaN;
  const msB = typeof b === "string" ? Date.parse(b) : Number.NaN;
  if (Number.isFinite(msA) && Number.isFinite(msB)) {
    return msA >= msB ? a : b;
  }
  return Number.isFinite(msA) ? a : Number.isFinite(msB) ? b : undefined;
}

export async function readOwnerReleaseEvidence({ github, context, env }) {
  const pullNumber = Number(env.PR_NUMBER || "0");
  const headSha = String(env.HEAD_SHA || "").trim();
  if (!Number.isInteger(pullNumber) || pullNumber <= 0) return null;
  const repo = context.repo;
  const [rawReviews, rawComments, rawEvents] = await Promise.all([
    listPullRequestReviews(github, repo, pullNumber),
    listIssueComments({ github, repo, issueNumber: pullNumber }),
    listIssueEvents(github, repo, pullNumber),
  ]);

  const reviews = rawReviews.map((review) => ({
    authorLogin: typeof review?.user?.login === "string" ? review.user.login : undefined,
    authorId: typeof review?.user?.id === "number" ? review.user.id : undefined,
    state: String(review?.state ?? ""),
    commitId: typeof review?.commit_id === "string" ? review.commit_id : undefined,
    submittedAt: typeof review?.submitted_at === "string" ? review.submitted_at : undefined,
  }));

  const comments = rawComments.map((comment) => ({
    authorLogin: typeof comment?.user?.login === "string" ? comment.user.login : undefined,
    authorId: typeof comment?.user?.id === "number" ? comment.user.id : undefined,
    body: String(comment?.body ?? ""),
    createdAt: typeof comment?.created_at === "string" ? comment.created_at : undefined,
    updatedAt: typeof comment?.updated_at === "string" ? comment.updated_at : undefined,
    performedViaGithubApp: Boolean(comment?.performed_via_github_app),
  }));

  const hold = findLatestHoldForSha(rawComments, headSha);
  const holdCreatedAt = pickLatestIsoTimestamp(
    findLatestNeedsHumanLabelTimestamp(rawEvents),
    hold?.iso,
  );
  const codexComments = rawComments
    .filter((comment) => isTrustedCodexCommentAuthor(comment?.user, CODEX_BOT_USER_ID))
    .map(({ user, body, created_at, updated_at }) => ({ user, body, created_at, updated_at }));
  return {
    reviews,
    comments,
    ...(codexComments.length > 0 && {
      codexAdvisoryReceipt: {
        comments: codexComments,
        baseChangedAt: latestBaseChange(rawEvents.filter(Boolean)).at,
      },
    }),
    ...(holdCreatedAt === undefined ? {} : { holdCreatedAt }),
    ...(hold?.review ? { held: hold } : {}),
  };
}

export async function collectOwnerReleaseEvidence({ github, context, env = process.env }) {
  const outFile = String(env.OWNER_RELEASE_OUT || "").trim();
  const evidence = outFile && (await readOwnerReleaseEvidence({ github, context, env }));
  if (!evidence) return { collected: false };
  const { reviews, comments } = evidence;
  fs.writeFileSync(outFile, JSON.stringify(evidence), "utf8");
  return { collected: true, reviewCount: reviews.length, commentCount: comments.length };
}
