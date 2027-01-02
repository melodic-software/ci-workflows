// @ts-check
import { spawnSync } from "node:child_process";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { APPROVAL_ENVIRONMENT } from "../actions/resolve-review-status/approval.mjs";
import { hasRequiredReviewer } from "./find-approval-environment.mjs";

const REQUIRES_REVIEW_STATUS = fileURLToPath(
  new URL("../actions/pr-require-checks/check-contract/requires-review-status.sh", import.meta.url),
);

/** @param {{ repository: string, baseRef: string, token: string }} params */
function requiresReviewStatus({ repository, baseRef, token }) {
  const { status } = spawnSync("bash", [REQUIRES_REVIEW_STATUS, repository, baseRef], {
    env: { ...process.env, GH_TOKEN: token },
    stdio: "ignore",
  });
  return status === 0;
}

/**
 * The environment in which a person approves a pull request, or an empty string where the label
 * holds it: without the environment, its reviewer or the required review status, and also when
 * these cannot be read. Only pull requests to the default branch get the review status.
 *
 * @param {object} params
 * @param {(route: string) => Promise<any>} params.get reads the GitHub API with `token`
 * @param {() => Promise<{ base?: { ref?: string, repo?: { default_branch?: string } } }>} params.readPull
 * @param {string} params.repository
 * @param {string} params.token needs `actions: read` in a private repository
 * @param {(message: string) => void} params.warn
 * @param {typeof requiresReviewStatus} [params.isStatusRequired]
 * @returns {Promise<string>}
 */
export async function findDemandEnvironment({
  get,
  readPull,
  repository,
  token,
  warn,
  isStatusRequired = requiresReviewStatus,
}) {
  if (!token) return "";
  try {
    const { base } = await readPull();
    const baseRef = base?.ref;
    if (!baseRef || baseRef !== base?.repo?.default_branch) return "";
    const environment = await get(`/repos/${repository}/environments/${APPROVAL_ENVIRONMENT}`);
    const isActive =
      hasRequiredReviewer(environment) && isStatusRequired({ repository, baseRef, token });
    return isActive ? APPROVAL_ENVIRONMENT : "";
  } catch (error) {
    const { status, message } = /** @type {{ status?: number, message?: string }} */ (error);
    if (status !== 404) {
      warn(
        `Could not read whether '${APPROVAL_ENVIRONMENT}' is active (${message}), so a label holds the pull request. Fix: give the job actions: read.`,
      );
    }
    return "";
  }
}
