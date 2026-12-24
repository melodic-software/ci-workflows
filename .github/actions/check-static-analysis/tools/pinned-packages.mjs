import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { writeError } from "./step-log.mjs";

const HASH_PINNED_PACKAGE =
  /^[a-z\d][\w.-]*(?:\[[\w,.-]+\])?==[\w.!+]+(?: ?;[\w\s.'"<>=!~()]+)?(?: --hash=sha256:[\da-f]{64})+$/iu;
const NO_SUCH_WHEEL = "No solution found when resolving dependencies";
const COMPILE = '"uv pip compile --generate-hashes requirements.in -o requirements.txt"';
const FIXES = Object.freeze({
  unpinned: `Fix: list the packages by name in requirements.in, without a URL, a path or an option such as -e, then write the file with ${COMPILE}. Not a fix: a "type: ignore" on the import.`,
  noWheel:
    "Fix: pin a version that has a wheel for this runner, with its hash, or another package if none has one. Not a fix: removing the pin or its hash.",
  notInstalled: `Fix: if a download failed, run the job again. Otherwise delete the file and write it with ${COMPILE}. Not a fix: removing the pin or its hash.`,
});

function parseRequirements(text) {
  return text
    .split(/\r\n?|\n/u)
    .map((line) => line.replace(/(?:^|\s)#.*$/u, "").trimEnd())
    .join("\n")
    .replaceAll("\\\n", " ")
    .split("\n")
    .map((entry) => entry.replaceAll(/\s+/gu, " ").trim())
    .filter((entry) => entry !== "");
}

function installWheels(packages, installRoot, env) {
  const folder = fs.mkdtempSync(path.join(installRoot, "packages-"));
  const requirements = `${folder}.txt`;
  fs.writeFileSync(requirements, `${packages.join("\n")}\n`, "utf8");
  const [binary, ...args] = [
    "uv",
    "pip",
    "install",
    "--quiet",
    "--no-config",
    "--only-binary=:all:",
    "--require-hashes",
    "--no-compile-bytecode",
    `--prefix=${folder}`,
    `--requirements=${requirements}`,
  ];
  const { status, stderr, error } = spawnSync(binary, args, {
    cwd: installRoot,
    env,
    encoding: "utf8",
  });
  if (error) throw new Error(`uv did not start: ${error.message}`);
  if (status === 0) return { folder };
  return {
    problem: `uv could not install them: ${stderr.replaceAll(/\s+/gu, " ").trim()}`,
    fault: stderr.includes(NO_SUCH_WHEEL) ? "noWheel" : "notInstalled",
  };
}

function installPins(text, installRoot, env) {
  const packages = parseRequirements(text);
  if (packages.length === 0) return { folder: "" };
  const unpinned = packages.find((entry) => !HASH_PINNED_PACKAGE.test(entry));
  if (unpinned === undefined) return installWheels(packages, installRoot, env);
  return {
    problem: `${JSON.stringify(unpinned)} is not "name==version" with a sha256 hash`,
    fault: "unpinned",
  };
}

export function createPackageFolders(installRoot, env) {
  const folders = new Map();
  const install = ({ file, text, baseRef }) => {
    const { folder, problem, fault } = installPins(text, installRoot, env);
    if (folder !== undefined) return folder;
    const unseen = `ty does not see these packages, because ${problem}`;
    if (baseRef !== undefined) {
      writeError(`[notice] ${baseRef}:${file}: ${unseen}`);
      return "";
    }
    const message = `${file}: ${unseen}. ${FIXES[fault]}`;
    if (fault === "notInstalled") throw new Error(message);
    writeError(`[notice] ${message}`);
    return "";
  };
  return (pins) => {
    const key = JSON.stringify([pins.file, pins.text]);
    if (!folders.has(key)) folders.set(key, install(pins));
    return folders.get(key);
  };
}
