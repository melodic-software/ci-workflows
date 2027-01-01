import process from "node:process";

import { buildPatchCommands } from "./patch-recovery.mjs";

const { GITHUB_REPOSITORY, GITHUB_RUN_ID, PATCH_ARTIFACT } = process.env;
const { download, apply } = buildPatchCommands({
  repository: GITHUB_REPOSITORY,
  runId: GITHUB_RUN_ID,
  artifactName: PATCH_ARTIFACT,
});
process.stdout.write(
  `If this run pushes nothing, recover the patch with:\n${download}\n${apply}\n`,
);
