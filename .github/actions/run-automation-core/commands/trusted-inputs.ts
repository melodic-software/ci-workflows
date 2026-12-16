/**
 * Input checks for `invoke-agent-adapter` runs limited to trusted inputs: `trustedPromptsOnly`, or workspace overrides disallowed.
 */

import { existsSync, realpathSync, statSync } from "node:fs";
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
    if (overlapsAny(roots, [named, resolved])) {
      throw new Error(
        `trusted-only plugin-dirs entry must not overlap the checkout or working directory: ${dir}`,
      );
    }
    return resolved;
  });
}

/**
 * Refuses a trusted-only custom command whose binary is not an absolute path, or that names or
 * resolves to a place inside or above the checkout or the working directory.
 */
export function assertTrustedCustomCommandBinary(
  command: readonly string[],
  workspaceDir: string,
  workingDir: string = workspaceDir,
): void {
  const binary = command[0];
  if (
    typeof binary !== "string" ||
    binary.trim() === "" ||
    binary.includes("\0") ||
    !path.isAbsolute(binary)
  ) {
    throw new Error(
      `trusted-only custom-command argv[0] must be an absolute path outside workspace (got "${String(binary)}")`,
    );
  }
  if (binary.replaceAll("\\", "/").split("/").includes("..")) {
    throw new Error(
      `trusted-only custom-command argv[0] must not contain '..' segments: ${binary}`,
    );
  }
  const named = path.resolve(binary);
  const resolved = existsSync(named) ? realpathSync.native(named) : named;
  if (overlapsAny(agentRoots(workspaceDir, workingDir), [named, resolved])) {
    throw new Error(
      `trusted-only custom-command argv[0] must not overlap the checkout or working directory: ${binary}`,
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

function overlapsAny(
  roots: readonly string[],
  candidates: readonly string[],
): boolean {
  return roots.some((root) =>
    candidates.some(
      (candidate) => liesInside(root, candidate) || liesInside(candidate, root),
    ),
  );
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
