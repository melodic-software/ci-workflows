import fs from "node:fs";
import path from "node:path";

import { SecurityGuardError } from "#shared/kernel/index.ts";

export interface ProcReader {
  parentPid(pid: number): number | undefined;
  executable(pid: number): string | undefined;
}

const MAX_ANCESTORS = 64;
// Self-update links bin: https://github.com/actions/runner/blob/main/src/Misc/layoutbin/update.sh.template
const RUNNER_BIN_DIR = /^bin(?:\.\d+(?:\.\d+)*)?$/u;

// Config files: https://github.com/actions/runner/blob/main/src/Runner.Common/HostContext.cs (GetConfigFile)
export const RUNNER_ROOT_SECRET_ENTRIES: readonly string[] = Object.freeze([
  ".credentials",
  ".credentials_migrated",
  ".credentials_rsaparams",
  ".credential_store",
  ".credential_store.keychain",
  ".certificates",
  ".runner",
  ".runner_migrated",
  ".env",
  ".path",
  ".setup_info",
  "_diag",
]);
export const RUNNER_ROOT_SECRET_DIRS: readonly string[] = Object.freeze(["_diag"]);

const linuxProcReader: ProcReader = Object.freeze({
  parentPid(pid: number): number | undefined {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const ppid = Number(fields[1]);
      return Number.isInteger(ppid) && ppid > 0 ? ppid : undefined;
    } catch {
      return undefined;
    }
  },
  executable(pid: number): string | undefined {
    try {
      return fs.readlinkSync(`/proc/${pid}/exe`);
    } catch {
      return undefined;
    }
  },
});

export function findRunnerInstallRoot(
  pid: number = process.pid,
  reader: ProcReader = linuxProcReader,
): string | undefined {
  let current: number | undefined = pid;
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

// Why: Ubicloud writes a machine token and the address of its cache there.
export const MACHINE_ENVIRONMENT_FILE = "/etc/environment";

// Denying an absent entry mounts nothing (readDenyTargetOf): https://github.com/anthropic-experimental/sandbox-runtime/blob/main/src/sandbox/linux-sandbox-utils.ts
export function runnerRootDenyRead(runnerRoot: string | undefined): string[] {
  return runnerRoot === undefined
    ? []
    : RUNNER_ROOT_SECRET_ENTRIES.map((entry) => path.join(runnerRoot, entry));
}

export function missingRunnerRootProblem(
  runnerRoot: string | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: string = process.platform,
  exists: (file: string) => boolean = fs.existsSync,
): string | undefined {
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

export function resolveRunnerRoot(harness: string, given: string | undefined): string | undefined {
  if (given !== undefined || process.env.GITHUB_ACTIONS !== "true") return given;
  const runnerRoot = findRunnerInstallRoot();
  const problem = missingRunnerRootProblem(runnerRoot);
  if (problem !== undefined) {
    throw new SecurityGuardError("RUNNER_ROOT_NOT_FOUND", `${harness} driver ${problem}`);
  }
  if (runnerRoot === undefined && process.platform === "linux") {
    process.stderr.write(
      `::warning::${harness} driver found no Runner.Worker ancestor; the agent is not denied the runner install root's registration files\n`,
    );
  }
  return runnerRoot;
}
