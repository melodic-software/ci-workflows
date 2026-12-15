/**
 * Locates the GitHub Actions runner install root (the directory holding `bin/Runner.Worker`,
 * `.credentials`, `.runner` and `_diag`) from the running job's process ancestry, so the
 * claude-code driver can deny sandboxed reads of it where the read block does not reach.
 */

import fs from "node:fs";
import path from "node:path";

export interface ProcReader {
  parentPid(pid: number): number | undefined;
  executable(pid: number): string | undefined;
}

const MAX_ANCESTORS = 64;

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

/** Walks the ancestors of `pid` to the `Runner.Worker` process and returns `<root>` of its `<root>/bin/Runner.Worker`. */
export function findRunnerInstallRoot(
  pid: number = process.pid,
  reader: ProcReader = linuxProcReader,
): string | undefined {
  let current: number | undefined = pid;
  for (let depth = 0; current !== undefined && depth < MAX_ANCESTORS; depth++) {
    const exe = reader.executable(current);
    if (
      exe !== undefined &&
      path.posix.basename(exe) === "Runner.Worker" &&
      path.posix.basename(path.posix.dirname(exe)) === "bin"
    ) {
      return path.posix.dirname(path.posix.dirname(exe));
    }
    current = reader.parentPid(current);
  }
  return undefined;
}
