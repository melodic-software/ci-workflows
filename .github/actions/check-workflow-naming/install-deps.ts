import process from "node:process";

import { installStandardsComponent } from "../../scripts/install-standards-component.ts";
import workflowCommands from "../../scripts/workflow-commands.cjs";

const { problem } = await installStandardsComponent({
  standardsRoot: process.env.STANDARDS_ROOT ?? "",
  component: "github-actions-conventions",
  entry: "naming-lint.mjs",
});
if (problem !== undefined) {
  process.stdout.write(`::error::${workflowCommands.escapeData(problem)}\n`);
  process.exitCode = 1;
}
