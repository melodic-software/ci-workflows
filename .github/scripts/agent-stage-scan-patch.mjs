import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { leaveOutUnreadFiles } from "../actions/publish-verified-commit/staged-entries.mjs";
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

function scanChange({ SCAN_TOOLS_DIR, STANDARDS_DIR }) {
  try {
    installScanner(SCAN_TOOLS_DIR);
    return leaveOutUnreadFiles({ cwd: process.cwd(), standardsDir: STANDARDS_DIR });
  } catch (error) {
    return {
      rejection: `content scan did not run: ${error instanceof Error ? error.message : String(error)}. Fix: read the output above, then start the run again.`,
    };
  }
}

const { rejection, omission } = scanChange(process.env);
const reason = rejection || omission;
if (reason) {
  const title = rejection
    ? "error title=The change of the agent is not stored"
    : "warning title=A part of the change of the agent is not stored";
  process.stdout.write(`::${title}::${workflowCommands.escapeData(reason)}\n`);
  writeFileSync(process.env.SCAN_REJECTION_FILE, reason.replaceAll(/[\r\n]+/gu, " "));
}
if (rejection) process.exitCode = 1;
