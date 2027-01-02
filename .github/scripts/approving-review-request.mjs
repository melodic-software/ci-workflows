import process from "node:process";

import { PR_LABELS } from "#automation-core/work-tracking";

import { findAnswer } from "../actions/resolve-review-status/approving-review.mjs";
import { findLabel } from "./automation-pr-review-label-state.mjs";
import { loadTrustedList, trustedListPath } from "./trusted-actors/trusted-actors-core.mjs";

const pullOf = ({ context, env }) => ({ ...context.repo, pull_number: Number(env.PR_NUMBER) });

export async function checkApprovingReview({ env = process.env, ...runtime }) {
  const { github, core } = runtime;
  const { data: pr } = await github.rest.pulls.get(pullOf({ ...runtime, env }));
  if (pr.user?.type !== "Bot" || findLabel(pr, PR_LABELS.NEEDS_HUMAN)) return;
  core.setOutput("approving-review", "true");
}

async function requestReview({ env, ...runtime }) {
  const { github } = runtime;
  const pull = pullOf({ ...runtime, env });
  const { humans, logins } = loadTrustedList(trustedListPath(env));
  const reviews = await github.paginate(github.rest.pulls.listReviews, { ...pull, per_page: 100 });
  if (findAnswer(reviews, { trustedPeople: humans, headSha: env.HEAD_SHA })) return;
  const reviewers = [...logins].filter(([, id]) => humans.has(id)).map(([login]) => login);
  await github.rest.pulls.requestReviewers({ ...pull, reviewers });
}

export async function requestApprovingReview({ env = process.env, ...runtime }) {
  try {
    await requestReview({ ...runtime, env });
  } catch (error) {
    runtime.core.warning(
      `Could not request a review of #${env.PR_NUMBER}: ${error?.message || String(error)}. The pull request stays on hold. Fix: request the review by hand, or approve the pull request without a request.`,
    );
  }
}
