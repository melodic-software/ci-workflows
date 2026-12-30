import fs from "node:fs";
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

const BINARY_SIGNATURE = "glTF";
const DESCRIPTION_LENGTH_OFFSET = 12;
const DESCRIPTION_OFFSET = 20;

function readDescription(model) {
  const bytes = fs.readFileSync(model);
  if (bytes.toString("latin1", 0, BINARY_SIGNATURE.length) !== BINARY_SIGNATURE)
    return bytes.toString();
  const length = bytes.readUInt32LE(DESCRIPTION_LENGTH_OFFSET);
  return bytes.toString("utf8", DESCRIPTION_OFFSET, DESCRIPTION_OFFSET + length);
}

function listNamedFiles(rootDir, model) {
  const names = [];
  const keepAddress = (key, value) => {
    if (key === "uri" && typeof value === "string" && !value.startsWith("data:")) {
      names.push(path.posix.join(path.posix.dirname(model), decodeURIComponent(value)));
    }
    return value;
  };
  try {
    JSON.parse(readDescription(path.join(rootDir, model)), keepAddress);
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof RangeError || error instanceof URIError))
      throw error;
  }
  return names;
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
    listLoadedFiles: listNamedFiles,
    emptyMessage: "No glTF models found",
    scanDir: (cwd, models, base) => {
      if (models.length === 0) return [];
      return base ? validateWithBaseResources(models, base) : validateModels(cwd, models, options);
    },
  });
}
