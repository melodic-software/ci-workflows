import process from "node:process";

import { DEFAULT_STAGE_ROUTING, SECTIONED_PROMPT_STAGES } from "#automation-core/config";

import { createGitRunner } from "../../scripts/stage-default-branch.mjs";
import { composeStagePrompt } from "../../scripts/stage-review-prompts.mjs";
import { loadWorkspaceConfig } from "../run-automation-core/commands/shared.ts";

const { config } = loadWorkspaceConfig({
  workspaceDir: process.cwd(),
  configPath: process.env.CONFIG_PATH ?? "",
  allowWorkspaceOverride: true,
});
const git = createGitRunner({});

for (const stage of SECTIONED_PROMPT_STAGES) {
  const promptFile = config.execution.stages[stage]?.prompt ?? DEFAULT_STAGE_ROUTING[stage].prompt;
  try {
    composeStagePrompt(git, "HEAD", stage, promptFile);
  } catch (error) {
    process.stderr.write(`${error.message.replaceAll(/[\r\n]/gu, " ")}\n`);
    process.exitCode = 1;
  }
}
