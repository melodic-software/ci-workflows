"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const {
  FILE_COMMAND_VARIABLES,
  LaneError,
  sandboxEnabled,
} = require("./lane-shared.cjs");
const { expectedBaseUrl, settingsProblem } = require("./managed-settings.cjs");

const DOCKER_SOCKET = "/var/run/docker.sock";
const BWRAP_PROBE = ["--unshare-pid", "--dev-bind", "/", "/", "true"];
const UNSAFE_VARIABLES = new Set([
  "NODE_OPTIONS",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "BASH_ENV",
  "NODE_EXTRA_CA_CERTS",
  "NODE_TLS_REJECT_UNAUTHORIZED",
]);

function snapshotFiles(baseEnv) {
  const snapshots = [];
  for (const name of FILE_COMMAND_VARIABLES) {
    const file = (baseEnv[name] ?? "").trim();
    if (file === "" || !fs.existsSync(file)) continue;
    snapshots.push({ file, content: fs.readFileSync(file) });
  }
  return snapshots;
}

function restoreFiles(snapshots) {
  for (const { file, content } of snapshots) {
    if (!fs.existsSync(file) || !fs.readFileSync(file).equals(content)) {
      fs.writeFileSync(file, content);
    }
  }
}

function readOnlyPaths(config, baseEnv, files = []) {
  const runnerWorkspace = (baseEnv.RUNNER_WORKSPACE ?? "").trim();
  const extra = config.readOnlyExtra ?? [];
  const missing = extra.filter((dir) => !fs.existsSync(dir));
  if (missing.length > 0) {
    throw new LaneError(
      `read-only-paths entries do not exist: ${missing.join(", ")}`,
    );
  }
  return [
    ...[
      path.join(config.workDir, "cli"),
      runnerWorkspace === ""
        ? ""
        : path.join(path.dirname(runnerWorkspace), "_actions"),
      ...files,
    ].filter((dir) => dir !== "" && fs.existsSync(dir)),
    ...extra,
  ];
}

function lockTrees(dirs, modes) {
  const walk = (entry) => {
    const info = fs.lstatSync(entry);
    if (info.isSymbolicLink()) return;
    modes.push({ entry, mode: info.mode & 0o7777 });
    fs.chmodSync(entry, info.mode & 0o7555);
    if (info.isDirectory()) {
      for (const name of fs.readdirSync(entry)) walk(path.join(entry, name));
    }
  };
  for (const dir of dirs) walk(dir);
}

function restoreModes(modes) {
  for (const { entry, mode } of modes.toReversed()) {
    try {
      fs.chmodSync(entry, mode);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}

function verifyManagedSettings(
  file,
  {
    open = fs.openSync,
    fstat,
    stat,
    read = fs.readFileSync,
    close = fs.closeSync,
    loopbackBaseUrl = "",
  } = {},
) {
  const { baseUrl, problem } = expectedBaseUrl(loopbackBaseUrl);
  if (problem !== undefined) throw new LaneError(problem);
  const statFd = fstat ?? stat ?? fs.fstatSync;
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = open(file, openFlags);
  } catch (error) {
    if (error?.code === "ELOOP") {
      throw new LaneError(`${file} must not be a symbolic link`);
    }
    throw new LaneError(
      `${file} is missing: run the apply-claude-managed-settings action before runner isolation`,
    );
  }
  let settings;
  try {
    const info = statFd(fd);
    const isRegularFile =
      typeof info.isFile === "function"
        ? info.isFile()
        : (info.mode & fs.constants.S_IFMT) === fs.constants.S_IFREG;
    if (!isRegularFile) {
      throw new LaneError(`${file} is not a regular file`);
    }
    if (info.uid !== 0) throw new LaneError(`${file} is not owned by root`);
    if ((info.mode & 0o022) !== 0)
      throw new LaneError(`${file} is writable by group or others`);
    try {
      settings = JSON.parse(read(fd, "utf8"));
    } catch {
      throw new LaneError(`${file} is not JSON`);
    }
  } finally {
    close(fd);
  }
  const wrong = settingsProblem(settings, baseUrl);
  if (wrong !== null) throw new LaneError(`${file} ${wrong}`);
}

function dockerReachable(socket) {
  if (!fs.existsSync(socket)) return false;
  try {
    fs.accessSync(socket, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function verifyEnvironment(env) {
  const unsafe = Object.keys(env)
    .filter((name) => {
      const upper = name.toUpperCase();
      return (
        UNSAFE_VARIABLES.has(upper) ||
        (upper.endsWith("_PROXY") && upper !== "NO_PROXY")
      );
    })
    .filter((name) => (env[name] ?? "") !== "")
    .sort();
  if (unsafe.length > 0) {
    throw new LaneError(
      `the step environment sets ${unsafe.join(", ")}: no head code may run before run-claude-cli, and none of these may reach the CLI`,
    );
  }
}

function verifyIsolation({
  managedSettings,
  env = process.env,
  spawn = spawnSync,
  dockerSocket = DOCKER_SOCKET,
  ...io
}) {
  verifyEnvironment(env);
  verifyManagedSettings(managedSettings, {
    ...io,
    loopbackBaseUrl: env.LANE_LOOPBACK_BASE_URL ?? "",
  });
  if (spawn("sudo", ["-n", "true"], { stdio: "ignore" }).status === 0) {
    throw new LaneError(
      "sudo still works: run runner isolation before run-claude-cli",
    );
  }
  if (dockerReachable(dockerSocket)) {
    throw new LaneError(
      `${dockerSocket} is writable: runner isolation must remove docker access`,
    );
  }
  const probe = spawn("bwrap", BWRAP_PROBE, { stdio: "ignore" });
  if (probe.error?.code === "ENOENT") {
    throw new LaneError(
      "bubblewrap is missing: CLAUDE_CODE_SUBPROCESS_ENV_SCRUB needs it",
    );
  }
  if (probe.status !== 0) {
    throw new LaneError(
      `bwrap ${BWRAP_PROBE.join(" ")} failed: bubblewrap cannot create a PID namespace. In a Docker worker, Docker's default seccomp profile blocks it: set the ci-runner target's seccompProfile: userns. On an Ubuntu 24.04 host run \`sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0\` in runner isolation, before sudo is removed (see .github/actions/install-subprocess-isolation)`,
    );
  }
  if (!sandboxEnabled(env)) return;
  const socat = spawn("socat", ["-V"], { stdio: "ignore" });
  if (socat.error || socat.status !== 0) {
    throw new LaneError(
      `socat is missing or does not run (${socat.error?.code ?? `exit ${socat.status}`}): Claude Code's sandbox needs it for its network proxy. Install it with bubblewrap in runner isolation, or set the sandbox input to false`,
    );
  }
}

module.exports = {
  lockTrees,
  readOnlyPaths,
  restoreFiles,
  restoreModes,
  snapshotFiles,
  verifyEnvironment,
  verifyIsolation,
  verifyManagedSettings,
};
