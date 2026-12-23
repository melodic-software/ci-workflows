/**
 * Shared helpers for `.github/actions/run-automation-core` subcommand modules.
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

import {
  type CapabilityTier,
  DEFAULT_AUTOMATION_CONFIG,
  DEFAULT_CONFIG_PATH,
  DEFAULT_STAGE_ROUTING,
  loadConfig,
  type ResolvedAutomationConfig,
} from "#automation-core/config";
import { writeGithubOutputs } from "#automation-core/runtime";
import levels from "../levels.json" with { type: "json" };
import type { CommandExecutionContext } from "./batch.ts";

export { DEFAULT_STAGE_ROUTING };

export const BUNDLED_ROOT = path.resolve(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "..",
);

export const CONFIG_PROBE_CANDIDATES = Object.freeze([
  DEFAULT_CONFIG_PATH,
  ".github/automation.json",
]);

export const MODEL_BY_LEVEL: Readonly<Record<CapabilityTier, string>> = levels;

export function writeOutputs(
  outputs: Readonly<Record<string, string>>,
  outputFile: string | undefined,
): void {
  writeGithubOutputs(outputs, outputFile);
}

export function safeResolveWithin(
  rootDir: string,
  relativePath: string,
): string {
  if (path.isAbsolute(relativePath)) {
    throw new Error(`path must be repository-relative: ${relativePath}`);
  }
  const base = realpathSync(path.resolve(rootDir));
  const target = path.resolve(base, relativePath);
  if (!liesInside(base, target)) {
    throw new Error(`path escapes root directory: ${relativePath}`);
  }
  let probe = target;
  while (!existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (existsSync(probe)) {
    const realProbe = realpathSync(probe);
    if (!liesInside(base, realProbe)) {
      throw new Error(`symlink path escapes root directory: ${relativePath}`);
    }
  }
  return target;
}

export function resolvePromptOrSchemaFile(
  ctx: Pick<
    CommandExecutionContext,
    "workspaceDir" | "bundledRoot" | "allowWorkspaceOverride"
  >,
  relativePath: string,
): string {
  const { workspaceDir, bundledRoot } = ctx;
  if (ctx.allowWorkspaceOverride) {
    const consumerPath = safeResolveWithin(workspaceDir, relativePath);
    if (existsSync(consumerPath)) {
      return consumerPath;
    }
  }
  const bundledPath = safeResolveWithin(bundledRoot, relativePath);
  if (existsSync(bundledPath)) {
    return bundledPath;
  }
  throw new Error(
    `file not found in workspace or bundled defaults: ${relativePath}`,
  );
}

export interface WorkspaceConfigResult {
  readonly config: ResolvedAutomationConfig;
  readonly source: string;
}

const BUNDLED_CONFIG_RESULT: WorkspaceConfigResult = Object.freeze({
  config: DEFAULT_AUTOMATION_CONFIG,
  source: "defaults",
});

export function loadWorkspaceConfig(
  ctx: Pick<
    CommandExecutionContext,
    "workspaceDir" | "configPath" | "allowWorkspaceOverride"
  >,
): WorkspaceConfigResult {
  if (!ctx.allowWorkspaceOverride) {
    return BUNDLED_CONFIG_RESULT;
  }
  const { workspaceDir } = ctx;
  const configPath = ctx.configPath || DEFAULT_CONFIG_PATH;
  const candidates =
    configPath !== DEFAULT_CONFIG_PATH
      ? [configPath]
      : [...CONFIG_PROBE_CANDIDATES];
  let resolvedPath = "";
  let chosenSource = "";
  for (const candidate of candidates) {
    const fullPath = safeResolveWithin(workspaceDir, candidate);
    if (existsSync(fullPath)) {
      resolvedPath = fullPath;
      chosenSource = candidate;
      break;
    }
  }
  if (!resolvedPath) {
    return BUNDLED_CONFIG_RESULT;
  }
  const raw = readFileSync(resolvedPath, "utf8");
  return {
    config: loadConfig({ jsonText: raw, sourcePath: chosenSource }),
    source: chosenSource,
  };
}

export {
  collectJsonFiles,
  readOptionalPayload,
  readPayload,
  writePrettyJsonFile,
  writeRequestedOutputFile,
} from "./payload.ts";

export function liesInside(directory: string, candidate: string): boolean {
  const relative = path.relative(directory, candidate);
  return (
    !path.isAbsolute(relative) &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`)
  );
}

/** The absolute path of an existing file inside the workspace, otherwise undefined. */
export function resolveSafeFile(
  workspaceDir: string,
  candidatePath: string,
): string | undefined {
  const resolved = path.resolve(workspaceDir, candidatePath);
  const rel = path.relative(workspaceDir, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return undefined;
  }
  return existsSync(resolved) ? resolved : undefined;
}
