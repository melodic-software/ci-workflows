import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import { parseAutomationConfig } from "#automation-core/config";

const files = new Set(
  [process.env.CONFIG_PATH ?? "", "automation.json", ".github/automation.json"]
    .map((file) => path.posix.normalize(file.trim()))
    .filter((file) => file !== "." && existsSync(file)),
);

for (const file of files) {
  const outcome = parseAutomationConfig({
    jsonText: readFileSync(file, "utf8"),
    sourcePath: file,
  });
  if (outcome.ok) continue;
  for (const rejection of outcome.rejections) {
    const problem = `${file}: ${rejection.path}: ${rejection.message}`;
    process.stderr.write(`${problem.replaceAll(/[\r\n]/gu, " ")}\n`);
  }
  process.exitCode = 1;
}
