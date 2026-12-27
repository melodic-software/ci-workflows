import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { configFiles, refuse } from "./config-files.mjs";

const LOADER = "packages/automation-core/src/shared/configuration/index.ts";
const { parseAutomationConfig } = await import(
  pathToFileURL(path.resolve(process.env.RULES_DIRECTORY, LOADER)).href
);

for (const file of configFiles()) {
  const outcome = parseAutomationConfig({
    jsonText: readFileSync(file, "utf8"),
    sourcePath: file,
  });
  if (!outcome.ok) refuse(file, outcome.rejections);
}
