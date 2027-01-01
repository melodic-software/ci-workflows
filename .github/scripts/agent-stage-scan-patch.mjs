import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { checkStagedChange } from "../actions/publish-verified-commit/staged-entries.mjs";
import workflowCommands from "./workflow-commands.cjs";

const INSTALLER = fileURLToPath(
  new URL("../actions/publish-verified-commit/install-gitleaks.mjs", import.meta.url),
);

function installScanner(toolsDir) {
  const env = {
    ...process.env,
    RUNNER_TEMP: toolsDir,
    GITHUB_PATH: path.join(toolsDir, "github-path"),
  };
  execFileSync(process.execPath, [INSTALLER], { env, stdio: "inherit" });
  process.env.PATH = [path.join(toolsDir, "ci-workflows/bin"), process.env.PATH].join(
    path.delimiter,
  );
}

function findRejection({ SCAN_TOOLS_DIR, STANDARDS_DIR }) {
  try {
    installScanner(SCAN_TOOLS_DIR);
    return checkStagedChange({ cwd: process.cwd(), standardsDir: STANDARDS_DIR }).rejection;
  } catch (error) {
    return `content scan did not run: ${error instanceof Error ? error.message : String(error)}. Fix: read the output above, then start the run again.`;
  }
}

const rejection = findRejection(process.env);
if (rejection) {
  process.stdout.write(
    `::error title=The change of the agent is not stored::${workflowCommands.escapeData(rejection)}\n`,
  );
  writeFileSync(process.env.SCAN_REJECTION_FILE, rejection.replaceAll(/[\r\n]+/gu, " "));
  process.exitCode = 1;
}
