import fs from "node:fs";
import process from "node:process";

import { isTrustedAutomationBotComment, listIssueComments } from "#automation-core/code-hosting";

import { parseVerdictComment } from "../actions/_review-verdict/verdict-schema.mjs";

const STICKY_REVIEW_HEADER = "<!-- automation-review-pull-request -->";
const REVIEWS = ["code", "security"];

function listEscalatedReviews(body) {
  const { meta } = parseVerdictComment(body) ?? {};
  return meta ? REVIEWS.filter((review) => meta[review] === "escalate") : [];
}

function extractTrustedHold(comment, normalizedSha) {
  if (!isTrustedAutomationBotComment(comment)) return null;
  const body = String(comment?.body ?? "");
  if (
    !body.includes(STICKY_REVIEW_HEADER) ||
    !body.includes(`sha=${normalizedSha}`) ||
    !body.includes("outcome=hold")
  ) {
    return null;
  }
  const iso =
    typeof comment.updated_at === "string" && comment.updated_at.trim() !== ""
      ? comment.updated_at
      : typeof comment.created_at === "string"
        ? comment.created_at
        : "";
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? { iso, ms, escalatedReviews: listEscalatedReviews(body) } : null;
}

function findLatestHoldForSha(comments, headSha) {
  const normalizedSha = String(headSha || "")
    .trim()
    .toLowerCase();
  if (!normalizedSha) return undefined;
  let latest;
  for (const comment of comments) {
    const hold = extractTrustedHold(comment, normalizedSha);
    if (hold && hold.ms >= (latest?.ms ?? -1)) latest = hold;
  }
  return latest;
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

export async function collectOwnerReleaseEvidence({ github, context, env = process.env }) {
  const outFile = String(env.OWNER_RELEASE_OUT || "").trim();
  const pullNumber = Number(env.PR_NUMBER || "0");
  const headSha = String(env.HEAD_SHA || "").trim();
  if (!outFile || !Number.isInteger(pullNumber) || pullNumber <= 0) {
    return { collected: false };
  }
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
  const evidence = {
    reviews,
    comments,
    ...(holdCreatedAt === undefined ? {} : { holdCreatedAt }),
    escalatedReviews: hold?.escalatedReviews ?? [],
  };
  fs.writeFileSync(outFile, JSON.stringify(evidence), "utf8");
  return { collected: true, reviewCount: reviews.length, commentCount: comments.length };
}
