"use strict";

const fs = require("node:fs");
const path = require("node:path");

const MAX_ANCESTORS = 64;
const RUNNER_BIN_DIR = /^bin(?:\.\d+(?:\.\d+)*)?$/u;

const READ_BLOCKED_ROOTS = Object.freeze([
  "/Users",
  "/home",
  "/root",
  "/Volumes",
  "/mnt",
  "/media",
  "/run/media",
  "/srv",
]);

function underReadBlockedRoot(dir, home = "") {
  const real = (p) => (fs.existsSync(p) ? fs.realpathSync(p) : path.resolve(p));
  const resolved = real(dir);
  const roots = [...READ_BLOCKED_ROOTS];
  if (home.trim() !== "") roots.push(real(home.trim()));
  return roots.some(
    (root) => resolved === root || resolved.startsWith(`${root}/`),
  );
}

const RUNNER_ROOT_SECRET_ENTRIES = Object.freeze([
  ".credentials",
  ".credentials_rsaparams",
  ".runner",
  ".env",
  ".path",
  ".setup_info",
  "_diag",
]);

const linuxProcReader = Object.freeze({
  parentPid(pid) {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const ppid = Number(fields[1]);
      return Number.isInteger(ppid) && ppid > 0 ? ppid : undefined;
    } catch {
      return undefined;
    }
  },
  executable(pid) {
    try {
      return fs.readlinkSync(`/proc/${pid}/exe`);
    } catch {
      return undefined;
    }
  },
});

function findRunnerInstallRoot(pid = process.pid, reader = linuxProcReader) {
  let current = pid;
  for (let depth = 0; current !== undefined && depth < MAX_ANCESTORS; depth++) {
    const exe = reader.executable(current)?.replace(/ \(deleted\)$/u, "");
    if (
      exe !== undefined &&
      path.posix.basename(exe) === "Runner.Worker" &&
      RUNNER_BIN_DIR.test(path.posix.basename(path.posix.dirname(exe)))
    ) {
      return path.posix.dirname(path.posix.dirname(exe));
    }
    current = reader.parentPid(current);
  }
  return undefined;
}

function runnerRootDenyRead(runnerRoot) {
  return runnerRoot === undefined
    ? []
    : RUNNER_ROOT_SECRET_ENTRIES.map((entry) => path.join(runnerRoot, entry));
}

function missingRunnerRootProblem(
  runnerRoot,
  env = process.env,
  platform = process.platform,
  exists = fs.existsSync,
) {
  if (
    runnerRoot !== undefined ||
    env.GITHUB_ACTIONS !== "true" ||
    env.RUNNER_ENVIRONMENT !== "self-hosted" ||
    platform !== "linux" ||
    exists("/.dockerenv") ||
    exists("/run/.containerenv")
  ) {
    return undefined;
  }
  return "found no Runner.Worker ancestor on a self-hosted Linux runner outside a container, so sandboxed commands could read the runner's registration files";
}

function readDenyRules(paths) {
  return paths.map((file) => `Read(/${file})`);
}

module.exports = {
  READ_BLOCKED_ROOTS,
  RUNNER_ROOT_SECRET_ENTRIES,
  findRunnerInstallRoot,
  linuxProcReader,
  missingRunnerRootProblem,
  readDenyRules,
  runnerRootDenyRead,
  underReadBlockedRoot,
};
