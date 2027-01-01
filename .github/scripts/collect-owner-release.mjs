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

import { octokitGet, readCommitReview } from "../actions/_review-verdict/review-result.mjs";
import { TRUSTED_VERDICT_MARKERS } from "./automation-pr-review-holds.mjs";

const HOLD_RECORD =
  /\n\n<!-- automation-review-hold -->\n<!-- automation-review-hold:v1 sha=[0-9a-f]{40} label_event=\d+ -->$/u;

function readHeld(comments, { outcome, runId } = {}) {
  const comment = findLatestTrustedStickyComment({ comments, markers: TRUSTED_VERDICT_MARKERS });
  if (outcome !== "hold" || runId === undefined || !comment) return undefined;
  const body = String(comment.body ?? "").replaceAll("\r\n", "\n");
  return { runId, commentDigest: sha256Hex(body.replace(HOLD_RECORD, "")) };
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

function findLatestNeedsHumanEvent(events, kinds) {
  const matching = events.filter(
    (event) =>
      kinds.includes(event?.event) &&
      String(event?.label?.name ?? "")
        .trim()
        .toLowerCase() === "needs-human" &&
      Number.isFinite(Date.parse(event.created_at)),
  );
  return matching.reduce(
    (latest, event) =>
      latest && Date.parse(latest.created_at) > Date.parse(event.created_at) ? latest : event,
    undefined,
  );
}

function readLabelRemoval(events, heldSha) {
  const latest = findLatestNeedsHumanEvent(events, ["labeled", "unlabeled"]);
  if (latest?.event !== "unlabeled") return undefined;
  return {
    heldSha,
    authorLogin: typeof latest.actor?.login === "string" ? latest.actor.login : undefined,
    authorId: typeof latest.actor?.id === "number" ? latest.actor.id : undefined,
    removedAt: latest.created_at,
    performedViaGithubApp: Boolean(latest.performed_via_github_app),
  };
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
  const [rawReviews, rawComments, rawEvents, { result }] = await Promise.all([
    listPullRequestReviews(github, repo, pullNumber),
    listIssueComments({ github, repo, issueNumber: pullNumber }),
    listIssueEvents(github, repo, pullNumber),
    headSha
      ? readCommitReview({
          get: octokitGet(github),
          repository: `${repo.owner}/${repo.repo}`,
          sha: headSha,
        })
      : {},
  ]);

  const reviews = rawReviews.map((review) => ({
    authorLogin: typeof review?.user?.login === "string" ? review.user.login : undefined,
    authorId: typeof review?.user?.id === "number" ? review.user.id : undefined,
    state: String(review?.state ?? ""),
    commitId: typeof review?.commit_id === "string" ? review.commit_id : undefined,
    submittedAt: typeof review?.submitted_at === "string" ? review.submitted_at : undefined,
  }));

  const held = readHeld(rawComments, result);
  const holdCreatedAt = pickLatestIsoTimestamp(
    findLatestNeedsHumanEvent(rawEvents, ["labeled"])?.created_at,
    result?.outcome === "hold" ? result.writtenAt : undefined,
  );
  const labelRemoval = result?.releaseOffered ? readLabelRemoval(rawEvents, headSha) : undefined;
  const codexComments = rawComments
    .filter((comment) => isTrustedCodexCommentAuthor(comment?.user, CODEX_BOT_USER_ID))
    .map(({ user, body, created_at, updated_at }) => ({ user, body, created_at, updated_at }));
  return {
    reviews,
    ...(codexComments.length > 0 && {
      codexAdvisoryReceipt: {
        comments: codexComments,
        baseChangedAt: latestBaseChange(rawEvents.filter(Boolean)).at,
      },
    }),
    ...(holdCreatedAt === undefined ? {} : { holdCreatedAt }),
    ...(held ? { held } : {}),
    ...(labelRemoval ? { labelRemoval } : {}),
  };
}

export async function collectOwnerReleaseEvidence({ github, context, env = process.env }) {
  const outFile = String(env.OWNER_RELEASE_OUT || "").trim();
  const evidence = outFile && (await readOwnerReleaseEvidence({ github, context, env }));
  if (!evidence) return { collected: false };
  fs.writeFileSync(outFile, JSON.stringify(evidence), "utf8");
  return { collected: true, reviewCount: evidence.reviews.length };
}
