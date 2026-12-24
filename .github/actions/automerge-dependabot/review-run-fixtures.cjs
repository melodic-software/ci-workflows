"use strict";

const { execFileSync } = require("node:child_process");

const DEPENDABOT = { id: 49699333, login: "dependabot[bot]" };
const RUN_ID = 900;
const SHARED_REVIEW =
  "melodic-software/ci-workflows/.github/workflows/review-pull-request.yml@main";
const ZIP = `import sys, zipfile
with zipfile.ZipFile(sys.stdout.buffer, "w", zipfile.ZIP_DEFLATED) as archive:
    archive.writestr("review-state.json", sys.argv[1])`;

const stage = (overrides = {}) => ({
  verdict: "pass",
  provenance: "",
  findings_count: 0,
  partitions: [{ partition_id: "partition-01", verdict: "pass", provenance: "primary" }],
  ...overrides,
});

const reviewFile = ({ repository, prNumber, headSha }, overrides = {}) => ({
  schema_version: 1,
  repository,
  pr_number: prNumber,
  run_id: RUN_ID,
  run_attempt: 1,
  base_ref: "main",
  head_sha: headSha,
  code_review: stage(),
  security_review: stage(),
  ...overrides,
});

const reviewRun = ({ repository, headSha }, overrides = {}) => ({
  id: RUN_ID,
  run_attempt: 1,
  path: ".github/workflows/on-pull-request-review.yml",
  event: "workflow_run",
  display_title: `Dependabot review ${headSha}`,
  head_branch: "main",
  head_repository: { full_name: repository },
  actor: DEPENDABOT,
  status: "completed",
  conclusion: "success",
  referenced_workflows: [{ path: SHARED_REVIEW, ref: "refs/heads/main" }],
  ...overrides,
});

/** Stands in for `github.rest.actions` of a repository with one Dependabot review of `pull`. */
function reviewActions(pull, { run = {}, runs, file = {}, artifact = {}, error } = {}) {
  const listed = runs ?? [reviewRun(pull, run)];
  const zip = () =>
    execFileSync("python3", ["-I", "-c", ZIP, JSON.stringify(reviewFile(pull, file))]);
  return {
    listWorkflowRuns: async () => {
      if (error) throw error;
      return { data: listed };
    },
    listWorkflowRunArtifacts: async ({ run_id: id }) => ({
      data:
        id === RUN_ID
          ? [
              {
                id: 31,
                name: `automation-review-state-${pull.prNumber}-${RUN_ID}-1`,
                expired: false,
                ...artifact,
              },
            ]
          : [],
    }),
    downloadArtifact: async () => ({ data: zip() }),
  };
}

module.exports = { reviewActions, reviewRun, stage };
