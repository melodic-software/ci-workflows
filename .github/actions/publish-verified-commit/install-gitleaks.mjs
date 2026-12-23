import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

import workflowYaml from "../../scripts/workflow-yaml.cjs";

const actionFile = fileURLToPath(
  new URL("../gitleaks/action.yml", import.meta.url),
);
const installer = fileURLToPath(
  new URL("../_shared/install-release.sh", import.meta.url),
);

const action = workflowYaml.parseWorkflow(fs.readFileSync(actionFile, "utf8"));
const installStep = action.runs.steps.find((step) =>
  step.run?.includes("_shared/install-release.sh"),
);

function resolveForLinux(value) {
  const resolved = String(value)
    .replace(
      /\$\{\{ runner\.os == 'Windows' && [^|]+ \|\| (.+?) \}\}/gu,
      `\${{ $1 }}`,
    )
    .replace(/\$\{\{ '([^']*)' \}\}/gu, "$1")
    .replace(/\$\{\{ inputs\.([\w-]+) \}\}/gu, (_match, name) =>
      String(action.inputs[name].default),
    )
    .replaceAll(`\${{ runner.temp }}`, process.env.RUNNER_TEMP);
  if (resolved.includes("${{")) {
    throw new Error(
      `install-gitleaks: ${actionFile} uses an expression this script cannot resolve: ${resolved}. Fix: teach resolveForLinux that expression. Not a fix: a second copy of the pin.`,
    );
  }
  return resolved;
}

const pinnedRelease = Object.fromEntries(
  Object.entries(installStep.env).map(([name, value]) => [
    name,
    resolveForLinux(value),
  ]),
);

execFileSync("bash", [installer], {
  env: { ...process.env, ...pinnedRelease },
  stdio: "inherit",
});
