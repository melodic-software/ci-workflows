/**
 * Locates the GitHub Actions runner install root (the directory holding `bin/Runner.Worker`,
 * `.credentials`, `.runner` and `_diag`) from the running job's process ancestry, and names the
 * paths Claude Code must keep sandboxed commands and its Read tool out of.
 * factory-core and automation-core must not import each other, so each has a copy of this file;
 * `.github/scripts/runner-root.test.cjs` fails when the copies, or the run-claude-cli port, differ.
 */

import fs from "node:fs";
import path from "node:path";

export interface ProcReader {
  parentPid(pid: number): number | undefined;
  executable(pid: number): string | undefined;
}

const MAX_ANCESTORS = 64;
// A self-updated runner links bin to bin.<version>, and /proc/<pid>/exe resolves the link:
// https://github.com/actions/runner/blob/main/src/Misc/layoutbin/update.sh.template
const RUNNER_BIN_DIR = /^bin(?:\.\d+(?:\.\d+)*)?$/u;

// https://code.claude.com/docs/en/settings-reference#sandboxed-commands-under-the-block
export const READ_BLOCKED_ROOTS: readonly string[] = Object.freeze([
  "/Users",
  "/home",
  "/root",
  "/Volumes",
  "/mnt",
  "/media",
  "/run/media",
  "/srv",
]);

/** Whether `dir` resolves under a root the read block covers, or under `home` when given. */
export function underReadBlockedRoot(dir: string, home = ""): boolean {
  const real = (p: string) =>
    fs.existsSync(p) ? fs.realpathSync(p) : path.resolve(p);
  const resolved = real(dir);
  const roots = [...READ_BLOCKED_ROOTS];
  if (home.trim() !== "") roots.push(real(home.trim()));
  return roots.some(
    (root) => resolved === root || resolved.startsWith(`${root}/`),
  );
}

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
const RUNNER_ROOT_SECRET_DIRS: readonly string[] = Object.freeze(["_diag"]);

// Claude Code reads permissions.blockReadsOutsideWorkingDirectories from 2.1.257 on:
// https://code.claude.com/docs/en/settings-reference#permissions-blockreadsoutsideworkingdirectories
export const READ_BLOCK_MIN_CLI: readonly number[] = Object.freeze([2, 1, 257]);

/** Whether a `major.minor.patch` Claude Code version honors the read block. */
export function cliSupportsReadBlock(version: string): boolean {
  const parts = version.trim().split(".").map(Number);
  if (parts.length !== 3 || parts.some((part) => !Number.isInteger(part))) {
    return false;
  }
  const at = READ_BLOCK_MIN_CLI.findIndex((min, i) => parts[i] !== min);
  return at === -1 || Number(parts[at]) > Number(READ_BLOCK_MIN_CLI[at]);
}

export const linuxProcReader: ProcReader = Object.freeze({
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

/** Walks the ancestors of `pid` to the `Runner.Worker` process and returns `<root>` of its `<root>/bin[.<version>]/Runner.Worker`. */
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

/**
 * The runner root's registration and log entries. An absent entry is harmless to deny: the
 * sandbox mounts nothing for it (sandbox-runtime `src/sandbox/linux-sandbox-utils.ts`, readDenyTargetOf).
 */
export function runnerRootDenyRead(runnerRoot: string | undefined): string[] {
  return runnerRoot === undefined
    ? []
    : RUNNER_ROOT_SECRET_ENTRIES.map((entry) => path.join(runnerRoot, entry));
}

/**
 * Why a missing runner root must stop the run, or `undefined` when it need not: a self-hosted
 * Linux runner outside a container always has a `Runner.Worker` ancestor, so not finding one
 * means the deny list would silently miss the runner's credentials.
 */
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

/** `permissions.deny` rules keeping Claude's Read tool out of the same paths (`//` marks an absolute path). */
export function readDenyRules(paths: readonly string[]): string[] {
  return paths.flatMap((file) =>
    RUNNER_ROOT_SECRET_DIRS.includes(path.basename(file))
      ? [`Read(/${file})`, `Read(/${file}/**)`]
      : [`Read(/${file})`],
  );
}
