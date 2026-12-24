import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import workflowYaml from "#scripts/workflow-yaml";

import { writeError } from "./step-log.mjs";

const ACTIONS_DIR = path.join(import.meta.dirname, "../..");
const VERSION_PATTERN = /\d+(?:\.\d+)+\w*/u;
const VERSION_TIMEOUT_MS = 30_000;

export function readActionVersion(action) {
  const { inputs } = workflowYaml.parseWorkflow(
    fs.readFileSync(path.join(ACTIONS_DIR, action, "action.yml"), "utf8"),
  );
  return inputs.version.default;
}

function describeFoundVersion(binary, env) {
  const { error, status, stdout } = spawnSync(binary, ["--version"], {
    env,
    encoding: "utf8",
    timeout: VERSION_TIMEOUT_MS,
  });
  if (error?.code === "ENOENT") return "no such tool";
  return (status === 0 && VERSION_PATTERN.exec(stdout)?.[0]) || "one with an unreadable version";
}

export const isPinnedVersion = ({ binary, version }, env) =>
  describeFoundVersion(binary, env) === version;

const logged = new Set();

function logOnce(line) {
  if (logged.has(line)) return;
  logged.add(line);
  writeError(line);
}

export function resolvePinnedTool(pin, env, findPinned) {
  const { binary, version } = pin;
  const found = describeFoundVersion(binary, env);
  if (found === version) {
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

export const resolveUvTool = (pin, env) =>
  resolvePinnedTool(pin, env, () => ["uvx", `${pin.binary}@${pin.version}`]);
