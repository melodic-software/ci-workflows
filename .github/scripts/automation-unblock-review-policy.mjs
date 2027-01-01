import process from "node:process";

import { DEFAULT_REVIEW_POLICY, loadConfig } from "#automation-core/config";

/** REVIEW_POLICY is missing only where the job that resolves it failed. */
export function readResolvedReviewPolicy(env) {
  const json = String(env.REVIEW_POLICY || "").trim();
  if (json === "") {
    process.stderr.write(
      "::warning::The job that resolves the review policy handed over none, so the default limits apply to this report.\n",
    );
    return DEFAULT_REVIEW_POLICY;
  }
  return loadConfig({ raw: { schemaVersion: 1, reviewPolicy: JSON.parse(json) } }).reviewPolicy;
}
