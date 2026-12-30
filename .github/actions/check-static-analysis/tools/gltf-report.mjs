import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { repoPrefix } from "./git-files.mjs";

const NO_LIMIT = 0;
const ERROR_SEVERITY = 0;
const [validatorDir, ...models] = process.argv.slice(2);
const { validateBytes } = createRequire(import.meta.url)(validatorDir);
const repositoryRoot = fs.realpathSync(path.relative(repoPrefix(".") ?? "", "") || ".");

function readBeside(model, address) {
  const file = fs.realpathSync(path.join(path.dirname(model), decodeURIComponent(address)));
  if (!file.startsWith(`${repositoryRoot}${path.sep}`)) {
    throw new Error("The file is outside the repository.");
  }
  return fs.readFileSync(file);
}

async function listIssues(model) {
  try {
    const { issues } = await validateBytes(fs.readFileSync(model), {
      maxIssues: NO_LIMIT,
      externalResourceFunction: async (address) => readBeside(model, address),
    });
    return issues.messages;
  } catch (error) {
    return [{ severity: ERROR_SEVERITY, message: String(error) }];
  }
}

const report = {};
for (const model of models) report[model] = await listIssues(model);
process.stdout.write(JSON.stringify(report));
const hasError = Object.values(report)
  .flat()
  .some(({ severity }) => severity === ERROR_SEVERITY);
process.exitCode = hasError ? 1 : 0;
