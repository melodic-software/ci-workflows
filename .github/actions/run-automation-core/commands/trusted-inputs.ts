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
  const agentRoots = [ctx.workspaceDir, workingDir].flatMap((dir) => [
    path.resolve(dir),
    realpathSync.native(dir),
  ]);
  return requested.map((dir) => {
    const named = path.resolve(workingDir, dir);
    let resolved: string;
    try {
      resolved = realpathSync.native(named);
    } catch (error) {
      const code =
        error instanceof Error && "code" in error
          ? String(error.code)
          : "unknown";
      throw new Error(
        `trusted-only plugin-dirs entry must exist (${code}): ${dir}`,
      );
    }
    if (!statSync(resolved).isDirectory()) {
      throw new Error(
        `trusted-only plugin-dirs entry must be a folder: ${dir}`,
      );
    }
    if (
      agentRoots.some((root) =>
        [named, resolved].some(
          (candidate) =>
            liesInside(root, candidate) || liesInside(candidate, root),
        ),
      )
    ) {
      throw new Error(
        `trusted-only plugin-dirs entry must not overlap the checkout or working directory: ${dir}`,
      );
    }
    return resolved;
  });
}
