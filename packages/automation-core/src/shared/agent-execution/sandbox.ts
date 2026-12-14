/**
 * Bubblewrap and external sandbox command builders protecting `.git/hooks`, `.git/config`,
 * and configured read-only workspace mounts.
 */

import fs from "node:fs";
import path from "node:path";
import type { SandboxPolicy } from "#shared/kernel/index.ts";

export interface SandboxCommandSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly mode: "bwrap" | "external";
  readonly protectedPaths: readonly string[];
}

/** Collects `.git/hooks` and `.git/config` paths that must remain read-only inside the sandbox. */
export function protectGitMounts(workspaceDir: string): readonly string[] {
  const gitDir = path.join(path.resolve(workspaceDir), ".git");
  const candidates = [path.join(gitDir, "hooks"), path.join(gitDir, "config")];
  return Object.freeze(
    candidates.filter((candidate) => fs.existsSync(candidate)),
  );
}

/** Combines policy read-only paths and `.git` protected paths into a deduplicated existing list. */
export function collectReadOnlyMounts(
  policy: SandboxPolicy,
  extraReadOnlyPaths: readonly string[] = [],
): readonly string[] {
  const combined = [
    ...protectGitMounts(policy.workspaceDir),
    ...policy.readOnlyPaths,
    ...extraReadOnlyPaths,
  ];
  const resolved = new Set<string>();
  for (const item of combined) {
    const abs = path.resolve(item);
    if (fs.existsSync(abs)) {
      resolved.add(abs);
    }
  }
  return Object.freeze([...resolved]);
}

function appendSystemRoBinds(bwrapArgs: string[]): void {
  const systemDirs = [
    "/usr",
    "/bin",
    "/lib",
    "/lib64",
    "/etc/ssl",
    "/etc/resolv.conf",
  ];
  for (const sysDir of systemDirs) {
    if (fs.existsSync(sysDir)) {
      bwrapArgs.push("--ro-bind", sysDir, sysDir);
    }
  }
}

/**
 * Wraps `command` and `args` in Bubblewrap when `bwrap` isolation is active,
 * or preserves direct execution when external sandbox mode is active.
 */
export function buildSandboxCommand(params: {
  readonly command: string;
  readonly args: readonly string[];
  readonly sandbox: SandboxPolicy;
  readonly bwrapBinary?: string | undefined;
}): SandboxCommandSpec {
  const protectedPaths = collectReadOnlyMounts(params.sandbox);
  const mode = params.sandbox.mode ?? "external";
  if (mode === "external") {
    return Object.freeze({
      command: params.command,
      args: Object.freeze([...params.args]),
      mode: "external",
      protectedPaths,
    });
  }

  const workspace = path.resolve(params.sandbox.workspaceDir);
  const bwrapArgs: string[] = [
    "--die-with-parent",
    "--new-session",
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--tmpfs",
    "/tmp",
  ];
  appendSystemRoBinds(bwrapArgs);
  bwrapArgs.push("--bind", workspace, workspace);

  for (const roPath of protectedPaths) {
    bwrapArgs.push("--ro-bind", roPath, roPath);
  }
  if (params.sandbox.allowNetworkHosts.length === 0) {
    bwrapArgs.push("--unshare-net");
  }
  bwrapArgs.push("--", params.command, ...params.args);

  return Object.freeze({
    command: params.bwrapBinary ?? "bwrap",
    args: Object.freeze(bwrapArgs),
    mode: "bwrap",
    protectedPaths,
  });
}
