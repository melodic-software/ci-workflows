import { execFileSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { parseGitRawCachedDiff, validateStagedEntries } from "#automation-core/code-hosting";

import { findContentRejection } from "../actions/publish-verified-commit/content-scan.mjs";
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

function findUnscannableEntry() {
  const rawDiff = execFileSync("git", ["diff", "--cached", "--raw", "-z", "--no-renames"], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const { ok, reason } = validateStagedEntries(parseGitRawCachedDiff(rawDiff));
  return ok ? "" : `${reason}. Fix: start the run again without this entry in the change.`;
}

function findRejection({ SCAN_TOOLS_DIR, STANDARDS_DIR }) {
  try {
    installScanner(SCAN_TOOLS_DIR);
    return (
      findContentRejection({ cwd: process.cwd(), standardsDir: STANDARDS_DIR }) ||
      findUnscannableEntry()
    );
  } catch (error) {
    return `content scan did not run: ${error instanceof Error ? error.message : String(error)}. Fix: read the output above, then start the run again.`;
  }
}

const rejection = findRejection(process.env);
if (rejection) {
  process.stdout.write(
    `::error title=The change of the agent is not stored::${workflowCommands.escapeData(rejection)}\n`,
  );
  process.exitCode = 1;
}
