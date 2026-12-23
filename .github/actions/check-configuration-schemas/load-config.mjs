import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

import { parseAutomationConfig } from "#automation-core/config";
import { closestName } from "#automation-core/config/closest-name";

import workflowCommands from "../../scripts/workflow-commands.cjs";

const { escapeData, escapeProperty } = workflowCommands;
const WORKFLOW_DIRECTORIES = [
  ".github/workflows",
  path.join(import.meta.dirname, "..", "..", "workflows"),
];
const sortWords = (name) => name.split("-").sort().join("-");
const workflowNames = WORKFLOW_DIRECTORIES.filter((directory) => existsSync(directory))
  .flatMap((directory) => readdirSync(directory))
  .filter((file) => /\.ya?ml$/u.test(file))
  .map((file) => path.parse(file).name);
const nameBySortedWords = new Map(workflowNames.map((name) => [sortWords(name), name]));

function warnAboutUnknownCapability(file, id) {
  const closest =
    closestName(id, workflowNames) ??
    nameBySortedWords.get(closestName(sortWords(id), [...nameBySortedWords.keys()]));
  const fix =
    closest === undefined
      ? "use the name of the workflow file that it controls, without the extension, or delete it"
      : `name it "${closest}"`;
  const message = `capabilities.${id}: no workflow file in this repository or in melodic-software/ci-workflows has this name, so the setting may do nothing. Fix: ${fix}.`;
  process.stdout.write(`::warning file=${escapeProperty(file)}::${escapeData(message)}\n`);
}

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
  if (outcome.ok) {
    for (const id of Object.keys(outcome.config.capabilities)) {
      if (!workflowNames.includes(id)) warnAboutUnknownCapability(file, id);
    }
    continue;
  }
  for (const rejection of outcome.rejections) {
    const problem = `${file}: ${rejection.path}: ${rejection.message}`;
    process.stderr.write(`${problem.replaceAll(/[\r\n]/gu, " ")}\n`);
  }
  process.exitCode = 1;
}
