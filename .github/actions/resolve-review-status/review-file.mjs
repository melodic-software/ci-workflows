// @ts-check
import process from "node:process";

import {
  buildReviewNonPassStateArtifactName,
  buildReviewStateArtifactName,
} from "#automation-core/capabilities/pull-request-review";
import { REVIEW_STATUS_TEXT } from "#automation-core/code-hosting";

import { PASS_FILE_MEMBER } from "../_review-verdict/pass-file.mjs";
import { flattenFieldPages } from "../_review-verdict/verify-verdict.mjs";

/** @import { ReviewFile, Stage } from "../_review-verdict/types.ts" */
/** @import { ReviewFileRequest } from "./types.ts" */

const BLOCKING_SEVERITIES = new Set(["error", "critical"]);
const PRE_AI_PROVENANCES = new Set(["automation-off-deterministic", "degraded-deterministic"]);

/** @param {ReviewFileRequest & { prNumber: number }} params */
function findReviewFile({ gh, repository, runId, runAttempt, prNumber }) {
  const artifacts = flattenFieldPages(
    gh.rest(`repos/${repository}/actions/runs/${runId}/artifacts?per_page=100`, { paginate: true }),
    "artifacts",
  );
  for (let attempt = runAttempt; attempt > 0; attempt -= 1) {
    const names = [buildReviewStateArtifactName, buildReviewNonPassStateArtifactName].map(
      (nameOf) => nameOf(prNumber, runId, attempt),
    );
    const artifact = artifacts.find(({ name, expired }) => names.includes(name) && !expired);
    if (artifact) return artifact;
  }
  return undefined;
}

/** @param {ReviewFileRequest} params @returns {(prNumber: number) => ReviewFile} */
export const createReviewFileReader = (params) => (prNumber) => {
  const { gh, repository, runId } = params;
  try {
    const artifact = findReviewFile({ ...params, prNumber });
    if (!artifact) throw new Error("the run has no review file");
    return JSON.parse(gh.fetchArtifactFile(repository, artifact.id, PASS_FILE_MEMBER));
  } catch (error) {
    process.stdout.write(
      `::warning::The review file of run ${runId} could not be read, so the status names no details: ${String(error).split("\n", 1)[0]}\n`,
    );
    return {};
  }
};

/** @param {Stage | undefined} stage */
const isReviewedInFull = (stage) =>
  stage?.verdict === "pass" &&
  Number.isSafeInteger(stage.findings_count) &&
  (stage.partitions ?? [])
    .flatMap(({ findings }) => findings)
    .every(({ severity }) => !BLOCKING_SEVERITIES.has(String(severity).toLowerCase()));

/** @param {ReviewFile} review */
export function describePass({ code_review: code, security_review: security }) {
  const stages = [code, security];
  if (stages.some((stage) => PRE_AI_PROVENANCES.has(stage?.provenance ?? ""))) {
    return REVIEW_STATUS_TEXT.passedWithoutAi;
  }
  return stages.every(isReviewedInFull)
    ? REVIEW_STATUS_TEXT.passedInFull
    : REVIEW_STATUS_TEXT.passed;
}
