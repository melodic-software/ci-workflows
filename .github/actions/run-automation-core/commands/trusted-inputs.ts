/**
 * Input checks for `invoke-agent-adapter` runs limited to trusted inputs: `trustedPromptsOnly`, or workspace overrides disallowed.
 */

import { realpathSync, statSync } from "node:fs";
import path from "node:path";

import { parsePluginDirs } from "./adapter-payload.ts";
import type { CommandExecutionContext } from "./batch.ts";
import { liesInside } from "./shared.ts";

type TrustContext = Pick<
  CommandExecutionContext,
  "allowWorkspaceOverride" | "workspaceDir"
>;

export function runsTrustedOnly(
  ctx: TrustContext,
  payload: Readonly<Record<string, unknown>>,
): boolean {
  return (
    !ctx.allowWorkspaceOverride ||
    (typeof payload.trustedPromptsOnly === "boolean" &&
      payload.trustedPromptsOnly)
  );
}

/**
 * Returns the run's plugin folders. A trusted-only run gets each folder as the agent's CLI would
 * resolve it, from `workingDir` and through links, and refuses one that is not an existing folder
 * or that names or resolves to a place inside or above the checkout or the working directory.
 */
export function pluginDirsForRun(
  ctx: TrustContext,
  payload: Readonly<Record<string, unknown>>,
  workingDir: string,
): readonly string[] {
  const requested = parsePluginDirs(payload.pluginDirs);
  if (requested.length === 0 || !runsTrustedOnly(ctx, payload)) {
    return requested;
  }
  const roots = agentRoots(ctx.workspaceDir, workingDir);
  return requested.map((dir) => {
    const named = path.resolve(workingDir, dir);
    const resolved = resolveOrRefuse(
      named,
      "trusted-only plugin-dirs entry",
      dir,
    );
    if (!statSync(resolved).isDirectory()) {
      throw new Error(
        `trusted-only plugin-dirs entry must be a folder: ${dir}`,
      );
    }
    if (overlapsRoots(roots, named, resolved)) {
      throw new Error(
        `trusted-only plugin-dirs entry must not overlap the checkout or working directory: ${dir}`,
      );
    }
    return resolved;
  });
}

/**
 * In a trusted-only run, refuses the binary the run would start: the custom command's argv[0], or
 * else a `binary` override, unless it is an existing absolute path outside the checkout and the
 * working directory.
 */
export function assertTrustedRunBinaries(
  ctx: TrustContext,
  payload: Readonly<Record<string, unknown>>,
  command: readonly string[] | undefined,
  workingDir: string,
): void {
  if (!runsTrustedOnly(ctx, payload)) {
    return;
  }
  if (command && command.length > 0) {
    assertTrustedCustomCommandBinary(command, ctx.workspaceDir, workingDir);
    return;
  }
  const binary =
    typeof payload.binary === "string" ? payload.binary.trim() : "";
  if (binary !== "") {
    assertTrustedBinary(
      binary,
      "binary override",
      ctx.workspaceDir,
      workingDir,
    );
  }
}

export function assertTrustedCustomCommandBinary(
  command: readonly string[],
  workspaceDir: string,
  workingDir: string,
): void {
  assertTrustedBinary(
    command[0],
    "custom-command argv[0]",
    workspaceDir,
    workingDir,
  );
}

/**
 * Refuses a binary that is not an existing absolute path, or that names or resolves to a place
 * inside or above the checkout or the working directory.
 */
function assertTrustedBinary(
  binary: string | undefined,
  label: string,
  workspaceDir: string,
  workingDir: string,
): void {
  const subject = `trusted-only ${label}`;
  if (
    typeof binary !== "string" ||
    binary.trim() === "" ||
    binary.includes("\0") ||
    !path.isAbsolute(binary)
  ) {
    throw new Error(
      `${subject} must be an absolute path outside the checkout and working directory (got "${String(binary)}")`,
    );
  }
  if (binary.replaceAll("\\", "/").split("/").includes("..")) {
    throw new Error(`${subject} must not contain '..' segments: ${binary}`);
  }
  const named = path.resolve(binary);
  const resolved = resolveOrRefuse(named, subject, binary);
  if (overlapsRoots(agentRoots(workspaceDir, workingDir), named, resolved)) {
    throw new Error(
      `${subject} must not overlap the checkout or working directory: ${binary}`,
    );
  }
}

function agentRoots(workspaceDir: string, workingDir: string): string[] {
  return [workspaceDir, workingDir].flatMap((dir) => [
    path.resolve(dir),
    resolveOrRefuse(
      dir,
      "trusted-only run's checkout or working directory",
      dir,
    ),
  ]);
}

function overlapsRoots(
  roots: readonly string[],
  named: string,
  resolved: string,
): boolean {
  const ancestors = realAncestors(named);
  return roots.some(
    (root) =>
      [named, resolved].some(
        (candidate) =>
          liesInside(root, candidate) || liesInside(candidate, root),
      ) || ancestors.some((ancestor) => liesInside(root, ancestor)),
  );
}

function realAncestors(named: string): string[] {
  const ancestors: string[] = [];
  for (let dir = path.dirname(named); ; dir = path.dirname(dir)) {
    ancestors.push(
      resolveOrRefuse(dir, "trusted-only path's parent folder", dir),
    );
    if (path.dirname(dir) === dir) {
      return ancestors;
    }
  }
}

function resolveOrRefuse(
  target: string,
  subject: string,
  name: string,
): string {
  try {
    return realpathSync.native(target);
  } catch (error) {
    const code =
      error instanceof Error && "code" in error
        ? String(error.code)
        : "unknown";
    throw new Error(
      code === "ENOENT"
        ? `${subject} must exist: ${name}`
        : `${subject} could not be resolved (${code}): ${name}`,
    );
  }
}
