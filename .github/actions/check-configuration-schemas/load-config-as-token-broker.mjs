import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";

import workflowCommands from "../../scripts/workflow-commands.cjs";
import { configFiles, refuse } from "./config-files.mjs";
import { downloadRules, readContract, rejectionsOf } from "./token-broker-rules.mjs";

const directory = mkdtempSync(path.join(tmpdir(), "token-broker-rules-"));

async function rulesOfTheBroker() {
  try {
    const { sourceCommit, ignoredSections } = await readContract(process.env.BROKER_URL ?? "");
    const parse = await downloadRules(sourceCommit, directory);
    return { parse, ignoredSections };
  } catch (error) {
    const message = `Not checked whether the running token broker knows every setting in automation.json: ${error.message}.`;
    process.stdout.write(
      `::warning title=Configuration schemas::${workflowCommands.escapeData(message)}\n`,
    );
    return undefined;
  }
}

try {
  const rules = await rulesOfTheBroker();
  for (const file of rules ? configFiles() : []) {
    const text = readFileSync(file, "utf8");
    const rejections = rejectionsOf(rules.parse, file, text, rules.ignoredSections);
    if (rejections.length > 0) refuse(file, rejections);
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
