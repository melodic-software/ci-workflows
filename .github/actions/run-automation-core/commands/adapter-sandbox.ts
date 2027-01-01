import path from "node:path";
import process from "node:process";

import type { RunAgentPipelineInput } from "#automation-core/agent-execution";
import type { SandboxPolicy } from "#automation-core/types";

import { parseStrictBoolean, toStringArray } from "./adapter-payload.ts";
import { readTrimmedString } from "./payload.ts";

type InvokePayload = Readonly<Record<string, unknown>>;

function readCheckToolsDir(): readonly string[] {
  const dir = readTrimmedString(process.env.AUTOMATION_CHECK_TOOLS_DIR);
  return path.isAbsolute(dir) ? [dir] : [];
}

export function readLock(
  payload: InvokePayload,
  harness: string,
): Pick<RunAgentPipelineInput, "lockFileCommands" | "isolationLockDirs"> {
  const ownDirs = harness === "gemini" ? readCheckToolsDir() : [];
  const lockDirs = [...toStringArray(payload.isolationLockDirs), ...ownDirs];
  return {
    lockFileCommands:
      parseStrictBoolean(payload.lockFileCommands, "lockFileCommands") ??
      (ownDirs.length > 0 ? true : undefined),
    isolationLockDirs: lockDirs.length > 0 ? lockDirs : undefined,
  };
}

export function readSandboxPolicy(
  payload: InvokePayload,
  workingDir: string,
  harness: string,
): SandboxPolicy {
  const isExternal = payload.sandboxMode === "external" || payload.sandbox === false;
  const readOnlyPaths = [
    ...new Set([
      ...toStringArray(payload.readOnlyPaths),
      ...(harness === "claude-code" ? readCheckToolsDir() : []),
    ]),
  ];
  return { workspaceDir: workingDir, readOnlyPaths, mode: isExternal ? "external" : "bwrap" };
}
