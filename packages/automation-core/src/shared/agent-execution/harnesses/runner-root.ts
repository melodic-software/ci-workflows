import fs from "node:fs";
import path from "node:path";

interface ProcReader {
  parentPid(pid: number): number | undefined;
  executable(pid: number): string | undefined;
}

const MAX_ANCESTORS = 64;
// Self-update links bin: https://github.com/actions/runner/blob/main/src/Misc/layoutbin/update.sh.template
const RUNNER_BIN_DIR = /^bin(?:\.\d+(?:\.\d+)*)?$/u;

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
