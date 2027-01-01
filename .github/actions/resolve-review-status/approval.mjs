// @ts-check
import { REVIEW_CALLER_PATH } from "#automation-core/code-hosting";

/** @import { AnswerRequest, RejectionRequest, RunApproval } from "./types.ts" */

// Why: the lane that repairs a rejected merge does not get the name that the review caller sets.
const APPROVAL_ENVIRONMENT = "merge-approval";

/** @param {AnswerRequest} params @returns {Promise<RunApproval[]>} none when an untrusted account answered too */
export async function readTrustedAnswers({ get, repository, runId, environment, trustedPeople }) {
  /** @type {RunApproval[]} */
  const approvals = await get(`/repos/${repository}/actions/runs/${runId}/approvals`);
  const answers = approvals.filter(({ environments }) =>
    environments.some(({ name }) => name.toLowerCase() === environment.toLowerCase()),
  );
  return answers.every(({ user }) => trustedPeople.has(user?.id ?? 0)) ? answers : [];
}

/** @param {RejectionRequest} params @returns {Promise<string | undefined>} empty for a rejection without a comment */
export async function readRejectionComment({ workflowRun, ...request }) {
  if (workflowRun?.path !== REVIEW_CALLER_PATH) return undefined;
  const answers = await readTrustedAnswers({
    ...request,
    runId: workflowRun.id,
    environment: APPROVAL_ENVIRONMENT,
  });
  const isRejected = answers.length > 0 && answers.every(({ state }) => state === "rejected");
  if (!isRejected) return undefined;
  return answers.map(({ comment }) => comment ?? "").find((comment) => comment.trim()) ?? "";
}
