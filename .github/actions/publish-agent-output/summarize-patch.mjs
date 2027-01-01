import process from "node:process";

import { writeStepSummary } from "#automation-core/runtime";

import { buildPatchRecoverySummary } from "./patch-recovery.mjs";

const { GITHUB_REPOSITORY, GITHUB_RUN_ID, PATCH_ARTIFACT, RETENTION_DAYS } = process.env;

await writeStepSummary(
  buildPatchRecoverySummary({
    repository: GITHUB_REPOSITORY,
    runId: GITHUB_RUN_ID,
    artifactName: PATCH_ARTIFACT,
    retentionDays: RETENTION_DAYS,
  }),
);
