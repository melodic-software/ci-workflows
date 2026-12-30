import { PR_LABELS } from "#automation-core/work-tracking";

import { findLabel } from "./automation-pr-review-label-state.mjs";

export const APPROVAL_ENVIRONMENT = "merge-approval";

const hasRequiredReviewer = ({ protection_rules: rules = [] }) =>
  rules.some(({ type, reviewers = [] }) => type === "required_reviewers" && reviewers.length > 0);

async function readApprovalEnvironment({ github, context, core }) {
  try {
    const { data } = await github.rest.repos.getEnvironment({
      ...context.repo,
      environment_name: APPROVAL_ENVIRONMENT,
    });
    if (hasRequiredReviewer(data)) return APPROVAL_ENVIRONMENT;
    core.warning(
      `The environment '${APPROVAL_ENVIRONMENT}' has no required reviewer, so a hold uses the label '${PR_LABELS.NEEDS_HUMAN}'. Fix: add a required reviewer to the environment.`,
    );
  } catch (error) {
    if (error?.status === 404) return "";
    core.warning(
      `Could not read the environment '${APPROVAL_ENVIRONMENT}': ${error?.message || String(error)}. A hold uses the label '${PR_LABELS.NEEDS_HUMAN}'.`,
    );
  }
  return "";
}

/** Names the environment in which a held pull request waits for approval, or nothing when the label holds it. */
export async function findApprovalEnvironment({ github, context, core, env }) {
  const environment = await readApprovalEnvironment({ github, context, core });
  if (environment === "") return;
  const { data: pr } = await github.rest.pulls.get({
    ...context.repo,
    pull_number: Number(env.PR_NUMBER),
  });
  // Why: a label that is already there keeps its own release, or one hold would need two answers.
  if (!findLabel(pr, PR_LABELS.NEEDS_HUMAN)) core.setOutput("approval-environment", environment);
}
