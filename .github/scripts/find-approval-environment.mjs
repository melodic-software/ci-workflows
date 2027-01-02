import { readFileSync } from "node:fs";

import { PR_LABELS } from "#automation-core/work-tracking";

import { findLabel } from "./automation-pr-review-label-state.mjs";

export const { context: REVIEW_STATUS } = JSON.parse(
  readFileSync(new URL("../actions/resolve-review-status/policy.json", import.meta.url), "utf8"),
);

export const hasRequiredReviewer = ({ protection_rules: rules = [] }) =>
  rules.some(({ type, reviewers = [] }) => type === "required_reviewers" && reviewers.length > 0);

const holdsByLabel = `so a hold uses the label '${PR_LABELS.NEEDS_HUMAN}'`;

async function readEnvironment({ github, context, core, env }) {
  const name = env.APPROVAL_ENVIRONMENT;
  try {
    const { data } = await github.rest.repos.getEnvironment({
      ...context.repo,
      environment_name: name,
    });
    if (hasRequiredReviewer(data)) return data.name;
    core.warning(
      `The environment '${name}' has no required reviewer, ${holdsByLabel}. Fix: add a required reviewer to the environment.`,
    );
  } catch (error) {
    if (error?.status === 404) return "";
    core.warning(
      `Could not read the environment '${name}': ${error?.message || String(error)}, ${holdsByLabel}.`,
    );
  }
  return "";
}

export async function findApprovalEnvironment(runtime) {
  const environment = await readEnvironment(runtime);
  if (environment === "") return;
  const { github, context, core, env } = runtime;
  const { data: pr } = await github.rest.pulls.get({
    ...context.repo,
    pull_number: Number(env.PR_NUMBER),
  });
  if (findLabel(pr, PR_LABELS.NEEDS_HUMAN)) return;
  core.setOutput("approval-environment", environment);
}
