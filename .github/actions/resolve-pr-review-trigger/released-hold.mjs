// @ts-check
import { verifyOwnerReleaseReceipt } from "#automation-core/capabilities/merge-risk-policy";
import { REVIEW_CALLER_PATH } from "#automation-core/code-hosting";

import { readOwnerReleaseEvidence } from "../../scripts/collect-owner-release.mjs";
import { readAll } from "./eligibility.mjs";

/** @import { HeldPull, Reader, ReleaseRequest } from "./types.ts" */
/** @import { ChangedFile } from "../automerge-dependabot/types.ts" */

/** @param {HeldPull} params */
export async function changesReviewCaller({ request, repository, prNumber }) {
  /** @type {ChangedFile[]} */
  const files = await readAll(request, `/repos/${repository}/pulls/${prNumber}/files`);
  return files.some(
    ({ filename, previous_filename: previous }) =>
      filename === REVIEW_CALLER_PATH || previous === REVIEW_CALLER_PATH,
  );
}

/** @param {Reader} reader */
function createEvidenceClient({ request, repository }) {
  /** @param {string} route */
  const list = (route) => readAll(request, `/repos/${repository}/${route}`);
  return {
    /** @param {(query: object) => Promise<object[]>} read @param {object} query */
    paginate: (read, query) => read(query),
    rest: {
      pulls: {
        /** @param {{ pull_number: number }} query */
        listReviews: ({ pull_number: number }) => list(`pulls/${number}/reviews`),
      },
      issues: {
        /** @param {{ issue_number: number }} query */
        listComments: ({ issue_number: number }) => list(`issues/${number}/comments`),
        /** @param {{ issue_number: number }} query */
        listEvents: ({ issue_number: number }) => list(`issues/${number}/events`),
      },
    },
  };
}

/** @param {ReleaseRequest} params */
export async function isHoldReleased({ request, repository, prNumber, headSha, trustedPeople }) {
  const [owner, repo] = repository.split("/");
  const evidence = await readOwnerReleaseEvidence({
    github: createEvidenceClient({ request, repository }),
    context: { repo: { owner, repo } },
    env: { PR_NUMBER: String(prNumber), HEAD_SHA: headSha },
  });
  if (!evidence?.held) return false;
  const { valid } = verifyOwnerReleaseReceipt({
    ...evidence,
    expectedHeadSha: headSha,
    trustedOwnerIds: [...trustedPeople],
  });
  return valid;
}
