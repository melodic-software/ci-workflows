/**
 * Input checks for `invoke-agent-adapter` runs that take prompts only from trusted bundled defaults.
 */

import { realpathSync } from "node:fs";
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
 * resolve it, from `workingDir` and through links, and refuses one that is missing or that names
 * or resolves to a place inside the checkout or above it.
 */
export function pluginDirsForRun(
  ctx: TrustContext,
  payload: Readonly<Record<string, unknown>>,
  workingDir: string,
): readonly string[] {
  const requested = parsePluginDirs(payload.pluginDirs);
  if (!runsTrustedOnly(ctx, payload)) {
    return requested;
  }
  const checkout = [
    path.resolve(ctx.workspaceDir),
    realpathSync.native(ctx.workspaceDir),
  ];
  return requested.map((dir) => {
    const named = path.resolve(workingDir, dir);
    let resolved: string;
    try {
      resolved = realpathSync.native(named);
    } catch {
      throw new Error(`trusted-only plugin-dirs entry must exist: ${dir}`);
    }
    if (
      checkout.some((root) =>
        [named, resolved].some(
          (candidate) =>
            liesInside(root, candidate) || liesInside(candidate, root),
        ),
      )
    ) {
      throw new Error(
        `trusted-only plugin-dirs entry must not overlap the checkout: ${dir}`,
      );
    }
    return resolved;
  });
}
