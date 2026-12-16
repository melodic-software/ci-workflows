/**
 * Shared helpers for `.github/actions/run-automation-core` subcommand modules.
 */

import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import path from "node:path";

import {
  applyVerifierRoutingPolicy,
  type CapabilityTier,
  DEFAULT_AUTOMATION_CONFIG,
  DEFAULT_CONFIG_PATH,
  type EffortLevel,
  loadConfig,
  type ResolvedAutomationConfig,
  resolveCatalogModel,
} from "#automation-core/config";
import type { CommandExecutionContext } from "./batch.ts";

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

export interface StageDefaultSpec {
  readonly tier: CapabilityTier;
  readonly model: string;
  readonly effort: EffortLevel;
  readonly escalationEffort?: EffortLevel | undefined;
  readonly escalateOn?: readonly string[] | undefined;
  readonly maxTurns: number;
  readonly prompt: string;
  readonly schema: string;
  readonly inlineRefine?: boolean | undefined;
}

const BALANCED_CLAUDE_MODEL =
  resolveCatalogModel({ tier: "balanced", harness: "claude-code" })?.id ??
  "claude-sonnet-5-5";
const FRONTIER_CLAUDE_MODEL =
  resolveCatalogModel({ tier: "frontier", harness: "claude-code" })?.id ??
  "claude-opus-5-5";

export const DEFAULT_STAGE_ROUTING: Readonly<Record<string, StageDefaultSpec>> =
  Object.freeze({
    "work-triage": Object.freeze({
      tier: "balanced",
      model: BALANCED_CLAUDE_MODEL,
      effort: "medium",
      maxTurns: 20,
      prompt:
        "packages/automation-core/src/capabilities/work-triage/work-triage.md",
      schema:
        "packages/automation-core/src/capabilities/work-triage/work-triage.schema.json",
    }),
    exploration: Object.freeze({
      tier: "balanced",
      model: BALANCED_CLAUDE_MODEL,
      effort: "medium",
      maxTurns: 25,
      prompt:
        "packages/automation-core/src/capabilities/exploration/explore.md",
      schema:
        "packages/automation-core/src/capabilities/exploration/explore.schema.json",
    }),
    research: Object.freeze({
      tier: "balanced",
      model: BALANCED_CLAUDE_MODEL,
      effort: "high",
      maxTurns: 25,
      prompt: "packages/automation-core/src/capabilities/research/research.md",
      schema:
        "packages/automation-core/src/capabilities/research/research.schema.json",
    }),
    "work-implementation": Object.freeze({
      tier: "frontier",
      model: FRONTIER_CLAUDE_MODEL,
      effort: "high",
      escalationEffort: "xhigh",
      escalateOn: Object.freeze(["deterministic-failure"]),
      maxTurns: 60,
      prompt:
        "packages/automation-core/src/capabilities/work-implementation/implement.md",
      schema:
        "packages/automation-core/src/capabilities/work-implementation/implement.schema.json",
      inlineRefine: true,
    }),
    "code-review": Object.freeze({
      tier: "frontier",
      model: FRONTIER_CLAUDE_MODEL,
      effort: "high",
      maxTurns: 25,
      prompt:
        "packages/automation-core/src/capabilities/pull-request-review/code-review.md",
      schema:
        "packages/automation-core/src/capabilities/pull-request-review/code-review.schema.json",
    }),
    "security-review": Object.freeze({
      tier: "frontier",
      model: FRONTIER_CLAUDE_MODEL,
      effort: "high",
      maxTurns: 25,
      prompt:
        "packages/automation-core/src/capabilities/pull-request-review/security-review.md",
      schema:
        "packages/automation-core/src/capabilities/pull-request-review/security-review.schema.json",
    }),
    "spec-verify": Object.freeze({
      tier: "frontier",
      model: FRONTIER_CLAUDE_MODEL,
      effort: "high",
      maxTurns: 30,
      prompt:
        "packages/automation-core/src/capabilities/pull-request-review/spec-verify.md",
      schema:
        "packages/automation-core/src/capabilities/pull-request-review/spec-verify.schema.json",
    }),
    "pull-request-unblocking": Object.freeze({
      tier: "frontier",
      model: FRONTIER_CLAUDE_MODEL,
      effort: "high",
      escalationEffort: "xhigh",
      escalateOn: Object.freeze(["deterministic-failure"]),
      maxTurns: 60,
      prompt:
        "packages/automation-core/src/capabilities/pull-request-unblocking/unblock-fix.md",
      schema:
        "packages/automation-core/src/capabilities/pull-request-unblocking/unblock-fix.schema.json",
    }),
    "code-simplification": Object.freeze({
      tier: "balanced",
      model: BALANCED_CLAUDE_MODEL,
      effort: "medium",
      maxTurns: 40,
      prompt:
        "packages/automation-core/src/capabilities/code-simplification/simplify.md",
      schema:
        "packages/automation-core/src/capabilities/code-simplification/simplify.schema.json",
    }),
    "architecture-scanning": Object.freeze({
      tier: "frontier",
      model: FRONTIER_CLAUDE_MODEL,
      effort: "high",
      maxTurns: 30,
      prompt:
        "packages/automation-core/src/capabilities/architecture-scanning/architecture-scan.md",
      schema:
        "packages/automation-core/src/capabilities/architecture-scanning/architecture-scan.schema.json",
    }),
    "mutation-testing": Object.freeze({
      tier: "balanced",
      model: BALANCED_CLAUDE_MODEL,
      effort: "medium",
      maxTurns: 20,
      prompt:
        "packages/automation-core/src/capabilities/mutation-testing/mutation-test.md",
      schema:
        "packages/automation-core/src/capabilities/mutation-testing/mutation-test.schema.json",
    }),
    "code-tidying": Object.freeze({
      tier: "balanced",
      model: BALANCED_CLAUDE_MODEL,
      effort: "low",
      maxTurns: 30,
      prompt: "packages/automation-core/src/capabilities/code-tidying/tidy.md",
      schema:
        "packages/automation-core/src/capabilities/code-tidying/tidy.schema.json",
    }),
  });

export function writeOutputs(
  outputs: Readonly<Record<string, string>>,
  outputFile: string | undefined,
): void {
  if (!outputFile) return;
  const lines: string[] = [];
  for (const [key, value] of Object.entries(outputs)) {
    const text = String(value);
    if (text.includes("\n") || text.includes("\r")) {
      const delimiter = `EOF_${key}_${randomUUID()}`;
      lines.push(`${key}<<${delimiter}`, text, delimiter);
    } else {
      lines.push(`${key}=${text}`);
    }
  }
  appendFileSync(outputFile, `${lines.join("\n")}\n`, "utf8");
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
  if (options.promoteStaleVerifiers !== true) {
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

export {
  collectJsonFiles,
  readOptionalPayload,
  readPayload,
  writePrettyJsonFile,
} from "./payload.ts";

export function assertTrustedCustomCommandBinary(
  command: readonly string[],
  workspaceDir: string,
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
  const normalizedSegments = binary.replaceAll("\\", "/").split("/");
  if (normalizedSegments.includes("..")) {
    throw new Error(
      `trusted-only custom-command argv[0] must not contain '..' segments: ${binary}`,
    );
  }
  const baseWorkspace = existsSync(workspaceDir)
    ? realpathSync(path.resolve(workspaceDir))
    : path.resolve(workspaceDir);
  const resolvedBinary = existsSync(binary)
    ? realpathSync(path.resolve(binary))
    : path.resolve(binary);
  if (liesInside(baseWorkspace, resolvedBinary)) {
    throw new Error(
      `trusted-only custom-command argv[0] must lie outside workspace: ${binary}`,
    );
  }
}

export function liesInside(directory: string, candidate: string): boolean {
  const relative = path.relative(directory, candidate);
  return (
    !path.isAbsolute(relative) &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`)
  );
}
