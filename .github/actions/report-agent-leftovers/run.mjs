import process from "node:process";

import { writeStepSummary } from "#automation-core/runtime";

import { buildPatchRecoverySteps } from "../publish-agent-output/patch-recovery.mjs";
import { annotateEnvironmentProblems, readEnvironmentProblems } from "./environment-problems.mjs";

const { ENVIRONMENT_PROBLEMS, GITHUB_REPOSITORY, GITHUB_RUN_ID, PATCH_ARTIFACT, PUSHED } =
  process.env;

process.stdout.write(annotateEnvironmentProblems(readEnvironmentProblems(ENVIRONMENT_PROBLEMS)));

const steps = buildPatchRecoverySteps({
  repository: GITHUB_REPOSITORY,
  runId: GITHUB_RUN_ID,
  artifactName: PATCH_ARTIFACT,
  isPushed: PUSHED === "true",
});
if (steps) await writeStepSummary(`### Recover the change of the agent\n\n${steps}`);
