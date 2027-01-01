#!/usr/bin/env node

import process from "node:process";

import workflowCommands from "#scripts/workflow-commands";

import { runReportOutcome } from "./outcome.mjs";
import { runPrepare } from "./prepare.mjs";
import { runPublish } from "./publish.mjs";
import { runStageRepos } from "./stage-repos.mjs";

const operation = (process.env.AD_HOC_OPERATION ?? "").trim();

async function main() {
  if (operation === "prepare") {
    await runPrepare();
    return;
  }
  if (operation === "stage-repos") {
    await runStageRepos();
    return;
  }
  if (operation === "evaluate" || operation === "publish") {
    await runPublish();
    return;
  }
  if (operation === "report-outcome") {
    const { isFailed } = await runReportOutcome();
    if (isFailed) process.exitCode = 1;
    return;
  }
  throw new Error(`Unsupported run-ad-hoc-agent-ops operation: ${operation}`);
}

main().catch((error) => {
  process.stderr.write(
    `::error::${workflowCommands.escapeData(error instanceof Error ? error.message : String(error))}\n`,
  );
  process.exitCode = 1;
});
