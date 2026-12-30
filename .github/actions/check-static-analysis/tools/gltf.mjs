import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseGltfReport, UNCHECKED_GLTF_EXTENSION_CODE } from "#automation-core/checks";

import { everyFinding } from "./file-findings.mjs";
import { runFileScopedRatchet } from "./file-scoped.mjs";
import { GLTF_PATTERN, repoPrefix, withBaseTree } from "./git-snapshots.mjs";
import { provisionNpmPackage, runScanner } from "./npm-provisioner.mjs";

const PINNED_GLTF_VALIDATOR_VERSION = "2.0.0-dev.3.10";
const GLTF_VALIDATOR = {
  npmPackage: "gltf-validator",
  version: PINNED_GLTF_VALIDATOR_VERSION,
};
const REPORT_SCRIPT = fileURLToPath(new URL("./gltf-report.mjs", import.meta.url));

function validateModels(cwd, models, { env, repositoryRoot }) {
  return runScanner({
    tool: "gltf",
    command: [
      process.execPath,
      REPORT_SCRIPT,
      provisionNpmPackage(GLTF_VALIDATOR, env),
      repositoryRoot,
      ...models,
    ],
    cwd,
    env,
    findingsExitCodes: [1],
    parse: ({ stdout }) => parseGltfReport(stdout),
  });
}

export function checkGltf({ rootDir, env, mode, maxFindings, snapshot }) {
  const prefix = repoPrefix(rootDir) ?? "";
  const options = { env, repositoryRoot: path.relative(prefix, "") || "." };
  const validateWithBaseResources = (models, { ref, pathOf }) =>
    withBaseTree(rootDir, ref, (baseDir) =>
      models.flatMap((file) =>
        validateModels(baseDir, [path.posix.relative(prefix, pathOf(file))], options).map(
          (finding) => ({ ...finding, file }),
        ),
      ),
    );
  return runFileScopedRatchet({
    tool: "gltf",
    rootDir,
    mode,
    maxFindings,
    snapshot,
    filePattern: GLTF_PATTERN,
    heldToBase: everyFinding,
    reportOnly: ({ code }) => code === UNCHECKED_GLTF_EXTENSION_CODE,
    emptyMessage: "No glTF models found",
    scanDir: (cwd, models, base) => {
      if (models.length === 0) return [];
      return base ? validateWithBaseResources(models, base) : validateModels(cwd, models, options);
    },
  });
}
