import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";

import workflowCommands from "../../scripts/workflow-commands.cjs";
import { configFiles, refuse } from "./config-files.mjs";
import { downloadRules, readContract, rejectionsOf } from "./token-broker-rules.mjs";

const directory = mkdtempSync(path.join(tmpdir(), "token-broker-rules-"));

const withoutFix = ({ path: setting, message }) => ({
  path: setting,
  message: message.split(" Fix: ", 1)[0],
});

async function refusalsOfTheBroker() {
  const { sourceCommit, ignoredSections } = await readContract(process.env.BROKER_URL ?? "");
  const parse = await downloadRules(sourceCommit, directory);
  return [...configFiles()].map((file) => ({
    file,
    rejections: rejectionsOf(parse, file, readFileSync(file, "utf8"), ignoredSections),
  }));
}

try {
  for (const { file, rejections } of await refusalsOfTheBroker()) {
    if (rejections.length > 0) refuse(file, rejections.map(withoutFix));
  }
} catch (error) {
  const message = `Not checked whether the running token broker knows every setting in automation.json: ${error.message}.`;
  process.stdout.write(
    `::warning title=Configuration schemas::${workflowCommands.escapeData(message)}\n`,
  );
} finally {
  rmSync(directory, { recursive: true, force: true });
}
