import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import workflowYaml from "#scripts/workflow-yaml";

import { writeError } from "./step-log.mjs";

const ACTIONS_DIR = path.join(import.meta.dirname, "../..");
const VERSION_PATTERN = /\d+(?:\.\d+)+\w*(?:[-+][\w.+-]+)?/u;
const VERSION_TIMEOUT_MS = 30_000;

export function readActionVersion(action) {
  const { inputs } = workflowYaml.parseWorkflow(
    fs.readFileSync(path.join(ACTIONS_DIR, action, "action.yml"), "utf8"),
  );
  return inputs.version.default;
}

export function readRequirementsVersion(folder, tool) {
  const text = fs.readFileSync(path.join(ACTIONS_DIR, folder, `${tool}-requirements.txt`), "utf8");
  return new RegExp(`^${tool}==(\\S+) --hash=`, "mu").exec(text)[1];
}

export const readInstallerVersion = (installer) =>
  /^version="(.+)"$/mu.exec(fs.readFileSync(installer, "utf8"))[1];

const askVersion = (binary, env) =>
  spawnSync(binary, ["--version"], { env, encoding: "utf8", timeout: VERSION_TIMEOUT_MS });

const isMissing = ({ error }) => error?.code === "ENOENT";

function readInstalledNpmVersion({ binary, npmPackage }, env) {
  if (npmPackage === undefined) return undefined;
  const folder = (env.PATH ?? "")
    .split(path.delimiter)
    .find((dir) => fs.existsSync(path.join(dir, binary)));
  if (folder === undefined || !/[\\/]node_modules[\\/]\.bin$/u.test(folder)) return undefined;
  try {
    const manifest = path.join(folder, "..", npmPackage, "package.json");
    return JSON.parse(fs.readFileSync(manifest, "utf8")).version;
  } catch {
    return undefined;
  }
}

function describeFoundVersion(pin, env) {
  const { binary } = pin;
  const installed = readInstalledNpmVersion(pin, env);
  if (installed !== undefined) return installed;
  const answer = askVersion(binary, env);
  if (isMissing(answer)) return "no such tool";
  const { status, stdout } = answer;
  return (status === 0 && VERSION_PATTERN.exec(stdout)?.[0]) || "one with an unreadable version";
}

const isPin = ({ version, releaseSuffix = "" }, found) =>
  found === version || found === `${version}${releaseSuffix}`;

export const isPinnedVersion = (pin, env) => isPin(pin, describeFoundVersion(pin, env));

const logged = new Set();

function logOnce(line) {
  if (logged.has(line)) return;
  logged.add(line);
  writeError(line);
}

export function resolvePinnedTool(pin, env, findPinned) {
  const { binary, version } = pin;
  const found = describeFoundVersion(pin, env);
  if (isPin(pin, found)) {
    logOnce(`${binary}: using ${version} from PATH`);
    return [binary];
  }
  const command = findPinned();
  if (!command) {
    throw new Error(
      `${binary} ${version} is needed, but PATH has ${found}. Fix: install ${binary} ${version} and put it first on PATH. Not a fix: changing the pinned version to match the one on PATH.`,
    );
  }
  logOnce(`${binary}: using the pinned ${version} (${command.join(" ")}); PATH has ${found}`);
  return command;
}

const uvxTarget = ({ binary, version, uvPackage }) =>
  uvPackage === undefined
    ? [`${binary}@${version}`]
    : ["--from", `${uvPackage}==${version}`, binary];

export const resolveUvTool = (pin, env) =>
  resolvePinnedTool(pin, env, () =>
    isMissing(askVersion("uvx", env)) ? undefined : ["uvx", ...uvxTarget(pin)],
  );

export const isOnPath = (binary, env) => !isMissing(askVersion(binary, env));

export function requireOnPath(binary, env, howToInstall) {
  if (isOnPath(binary, env)) return;
  throw new Error(
    `${binary} is needed, but PATH has no such tool. Fix: ${howToInstall}. Not a fix: switching the check off.`,
  );
}
