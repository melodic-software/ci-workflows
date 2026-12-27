import process from "node:process";

import { DEPENDABOT_USER_ID } from "#automation-core/code-hosting";

import { createGhClient } from "../_review-verdict/gh-client.mjs";
import { proveReviewed } from "../_review-verdict/verify-verdict.mjs";
import { trustedListPath } from "../check-trusted-trigger/trusted-actors.mjs";
import { SHA_RE } from "./eligibility.mjs";

const isFirstAttemptOf = (run, runId) => run.id === runId && run.run_attempt === 1;

function createProofReader(gh, runId) {
  let baseSha = "";
  return {
    readBaseSha: () => baseSha,
    gh: {
      ...gh,
      rest(...request) {
        const answer = gh.rest(...request);
        if (!answer.workflow_runs) return answer;
        const others = answer.workflow_runs.filter((run) => !isFirstAttemptOf(run, runId));
        return { ...answer, workflow_runs: others };
      },
      fetchArtifactFile(...file) {
        const text = gh.fetchArtifactFile(...file);
        baseSha = JSON.parse(text).base_sha;
        return text;
      },
    },
  };
}

/**
 * True when the review file of the newest other run proves that this commit passed against the base
 * commit that a new review would read. Only a run that passed the risk check, and whose code review
 * and security review passed or were not needed, writes that file. A failed read is no proof.
 */
export function hasPassedReview({ env, pr, gh = createGhClient() }) {
  if (!SHA_RE.test(pr.base.sha)) return false;
  const reader = createProofReader(gh, Number(env.GITHUB_RUN_ID));
  try {
    const refusal = proveReviewed({
      gh: reader.gh,
      repository: env.GITHUB_REPOSITORY,
      pull: {
        number: pr.number,
        headSha: pr.head.sha,
        headRef: pr.head.ref,
        headRepo: pr.head.repo.full_name,
        createdAt: pr.created_at,
      },
      baseRef: pr.base.ref,
      trustedActorsFile: trustedListPath(env),
      isDependabot: pr.user.id === DEPENDABOT_USER_ID,
    });
    return refusal === "" && reader.readBaseSha() === pr.base.sha;
  } catch (error) {
    process.stdout.write(`::notice::No proof of an earlier review: ${error.message}\n`);
    return false;
  }
}
