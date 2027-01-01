import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { promisify } from "node:util";

import { BUNDLED_ROOT } from "#actions/run-automation-core/commands/shared.ts";

const TIMEOUT_MS = 900_000;
const MAX_REASON_LENGTH = 600;
const CHECK_TOOLS = ".github/actions/setup-check-tools/install.sh";
const SHARED_FILES = ".github/actions/download-shared-files/run.sh";
const EXCLUDE_CONTEXT = ".github/scripts/agent-stage-exclude-context.sh";
const DESCRIBE_SHARED_FILES = ".github/scripts/agent-stage-describe-shared-files.sh";
const NPM_PACKAGES = ".github/actions/install-agent-packages/npm.sh";
const GO_MODULES = ".github/actions/install-agent-packages/go.sh";

export function planPreparation(trackedFiles) {
  const names = new Set(trackedFiles.map((file) => path.basename(file)));
  return [
    ...(names.has("shared-files.json") ? [[SHARED_FILES, "fetch"]] : []),
    [EXCLUDE_CONTEXT],
    ...(names.has("shared-files.json") ? [[DESCRIBE_SHARED_FILES]] : []),
    [CHECK_TOOLS, "tools"],
    ...(names.has("package-lock.json") ? [[NPM_PACKAGES]] : []),
    ...(names.has("go.sum") ? [[GO_MODULES]] : []),
    [CHECK_TOOLS, "git-hooks"],
  ];
}

function envAfter(pathFile, envFile, pathBefore) {
  const lines = (file) => fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  const added = lines(envFile).map((line) => {
    const end = line.indexOf("=");
    return [line.slice(0, end), line.slice(end + 1)];
  });
  return {
    ...Object.fromEntries(added),
    PATH: [...lines(pathFile).reverse(), pathBefore].join(path.delimiter),
  };
}

export const toLogLines = (caseId, output) =>
  output
    .split(/\r\n|\r|\n/u)
    .filter(Boolean)
    .map((line) => `${caseId} | ${line.replaceAll("##[", String.raw`##\[`)}\n`)
    .join("");

async function runScript([script, ...args], caseId, options) {
  try {
    const { stdout } = await promisify(execFile)(
      "bash",
      [path.join(BUNDLED_ROOT, script), ...args],
      options,
    );
    process.stdout.write(toLogLines(caseId, stdout));
  } catch (error) {
    const output = `${error.stdout}${error.stderr}`.trim().slice(-MAX_REASON_LENGTH);
    throw new Error(`${path.basename(script)} failed: ${output || error.message}`, {
      cause: error,
    });
  }
}

export async function prepareCheckout({
  caseId,
  workingDir,
  runnerTemp,
  trackedFiles,
  standardsDir,
}) {
  fs.mkdirSync(runnerTemp, { recursive: true });
  const [pathFile, envFile, outputFile] = ["path", "env", "output"].map((name) => {
    const file = path.join(runnerTemp, `github-${name}`);
    fs.writeFileSync(file, "");
    return file;
  });
  const { PATH, HOME, LANG, TMPDIR, UV_PYTHON } = process.env;
  const env = {
    ...{ HOME, LANG, TMPDIR, UV_PYTHON },
    RUNNER_TEMP: runnerTemp,
    GITHUB_WORKSPACE: workingDir,
    GITHUB_PATH: pathFile,
    GITHUB_ENV: envFile,
    GITHUB_OUTPUT: outputFile,
    STANDARDS_CHECKOUT: standardsDir,
    SHARED_FILES_OUTCOME: "success",
  };
  for (const step of planPreparation(trackedFiles)) {
    const { PATH: pathNow } = envAfter(pathFile, envFile, PATH);
    await runScript(step, caseId, {
      cwd: workingDir,
      timeout: TIMEOUT_MS,
      env: { ...env, PATH: pathNow },
    });
  }
  return {
    RUNNER_TEMP: runnerTemp,
    AUTOMATION_INVOKE_STANDARDS_DIR: standardsDir,
    ...envAfter(pathFile, envFile, PATH),
  };
}
