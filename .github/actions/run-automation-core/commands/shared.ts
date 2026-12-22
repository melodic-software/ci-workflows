/**
 * Shared helpers for `.github/actions/run-automation-core` subcommand modules.
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";

import {
  applyVerifierRoutingPolicy,
  DEFAULT_AUTOMATION_CONFIG,
  DEFAULT_CONFIG_PATH,
  DEFAULT_STAGE_ROUTING,
  loadConfig,
  type ResolvedAutomationConfig,
  requireCatalogModel,
} from "#automation-core/config";
import { writeGithubOutputs } from "#automation-core/runtime";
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

export const BALANCED_CLAUDE_MODEL = requireCatalogModel({
  tier: "balanced",
  harness: "claude-code",
}).id;
export const FRONTIER_CLAUDE_MODEL = requireCatalogModel({
  tier: "frontier",
  harness: "claude-code",
}).id;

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

export interface VerifierPromotionSummary {
  readonly stage: string;
  readonly fromTier: string;
  readonly toTier: string;
  readonly reason: string;
}

export interface WorkspaceConfigResult {
  readonly config: ResolvedAutomationConfig;
  readonly source: string;
  readonly promotions: readonly VerifierPromotionSummary[];
}

const BUNDLED_CONFIG_RESULT: WorkspaceConfigResult = Object.freeze({
  config: DEFAULT_AUTOMATION_CONFIG,
  source: "defaults",
  promotions: [],
});

export function loadWorkspaceConfig(
  ctx: Pick<
    CommandExecutionContext,
    "workspaceDir" | "configPath" | "allowWorkspaceOverride"
  >,
  options: { readonly promoteStaleVerifiers?: boolean | undefined } = {},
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
  const baseConfig = loadConfig({ jsonText: raw, sourcePath: chosenSource });
  if (!options.promoteStaleVerifiers) {
    return {
      config: baseConfig,
      source: chosenSource,
      promotions: [],
    };
  }
  const verifierRouting = applyVerifierRoutingPolicy(
    baseConfig.execution.stages,
    {
      minimumTier: "balanced",
    },
  );
  return {
    config: {
      ...baseConfig,
      execution: {
        ...baseConfig.execution,
        stages: verifierRouting.stages,
      },
    },
    source: chosenSource,
    promotions: verifierRouting.promotions.map((entry) => ({
      stage: entry.stageId,
      fromTier: entry.previousTier,
      toTier: entry.promotedTier,
      reason: entry.reason,
    })),
  };
}

/** `loadWorkspaceConfig`, promoting stale verifiers when the step or its payload asks for it. */
export function loadPromotableWorkspaceConfig(
  ctx: CommandExecutionContext,
  payload: Readonly<Record<string, unknown>>,
): WorkspaceConfigResult {
  return loadWorkspaceConfig(ctx, {
    promoteStaleVerifiers: Boolean(
      ctx.promoteStaleVerifiers || payload.promoteStaleVerifiers,
    ),
  });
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
