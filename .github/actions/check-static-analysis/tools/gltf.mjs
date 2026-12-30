import { fileURLToPath } from "node:url";

import { parseGltfReport, UNCHECKED_GLTF_EXTENSION_CODE } from "#automation-core/checks";

import { everyFinding } from "./file-findings.mjs";
import { runFileScopedRatchet } from "./file-scoped.mjs";
import { GLTF_PATTERN } from "./git-snapshots.mjs";
import { provisionNpmPackage, runScanner } from "./npm-provisioner.mjs";

const PINNED_GLTF_VALIDATOR_VERSION = "2.0.0-dev.3.10";
const GLTF_VALIDATOR = {
  npmPackage: "gltf-validator",
  version: PINNED_GLTF_VALIDATOR_VERSION,
};
const REPORT_SCRIPT = fileURLToPath(new URL("./gltf-report.mjs", import.meta.url));

export function checkGltf({ rootDir, env, mode, maxFindings, snapshot }) {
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
    scanDir: (cwd, targets) =>
      targets.length === 0
        ? []
        : runScanner({
            tool: "gltf",
            command: [
              process.execPath,
              REPORT_SCRIPT,
              provisionNpmPackage(GLTF_VALIDATOR, env),
              ...targets,
            ],
            cwd,
            env,
            findingsExitCodes: [1],
            parse: ({ stdout }) => parseGltfReport(stdout),
          }),
  });
}
