import process from "node:process";

import { readHarnessProblemsJsonlFile } from "#shared/telemetry/index.ts";

export const MISSING_CHECK_TOOLS_FILE = "check-tools-harness-problems.jsonl";

export function describeMissingCheckTools(runnerTemp = process.env.RUNNER_TEMP ?? ""): string {
  if (runnerTemp === "") return "";
  const problems = readHarnessProblemsJsonlFile(runnerTemp, MISSING_CHECK_TOOLS_FILE, 50);
  if (problems.length === 0) return "";
  const lines = problems.map((entry) => `- ${typeof entry === "string" ? entry : entry.summary}`);
  return `\n\nThis run could not set up everything that the checks need. Report a check that fails for one of these reasons as not run, never as passed. The result of the run already names them:\n${lines.join("\n")}\n`;
}
