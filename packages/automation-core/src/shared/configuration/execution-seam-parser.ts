import { HARNESS_SET, normalizeCapabilityTier } from "./catalog.ts";
import { DEFAULT_AUTOMATION_CONFIG } from "./defaults.ts";
import { readStringMap } from "./seam-parsers.ts";
import {
  acceptedStageEntries,
  buildCanonicalExecutionStages,
  normalizeStageKey,
} from "./stage-normalization.ts";
import { parseSingleExecutionStage } from "./stage-parsers.ts";
import type {
  CapabilityTier,
  HarnessId,
  McpServerConfig,
  Rejection,
  ResolvedAutomationConfig,
  StageExecutionConfig,
} from "./types.ts";
import {
  isPlainObject,
  readOptionalEnum,
  readOptionalString,
  readOptionalStringArray,
} from "./validators.ts";

function parseMcpServerList(
  raw: unknown,
  rejections: Rejection[],
): readonly McpServerConfig[] {
  if (raw === undefined) {
    return DEFAULT_AUTOMATION_CONFIG.execution.mcpServers;
  }
  if (!Array.isArray(raw)) {
    rejections.push({
      path: "execution.mcpServers",
      message: "Expected array of MCP server definitions",
      code: "invalid-array",
    });
    return [];
  }
  const result: McpServerConfig[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    const path = `execution.mcpServers[${i}]`;
    if (!isPlainObject(item)) {
      rejections.push({
        path,
        message: "Expected object",
        code: "invalid-object",
      });
      continue;
    }
    const name = readOptionalString(item, "name", path, rejections);
    const transportRaw = readOptionalString(
      item,
      "transport",
      path,
      rejections,
    );
    if (
      name === undefined ||
      (transportRaw !== "stdio" &&
        transportRaw !== "http" &&
        transportRaw !== "sse")
    ) {
      rejections.push({
        path,
        message:
          'MCP server requires name and transport ("stdio"|"http"|"sse")',
        code: "invalid-mcp-server",
      });
      continue;
    }
    const command = readOptionalString(item, "command", path, rejections);
    const args = readOptionalStringArray(item, "args", path, rejections);
    const url = readOptionalString(item, "url", path, rejections);
    const envSecretRefs = readOptionalStringArray(
      item,
      "envSecretRefs",
      path,
      rejections,
    );
    const allowedStages = readOptionalStringArray(
      item,
      "allowedStages",
      path,
      rejections,
    );
    result.push({
      name,
      transport: transportRaw,
      ...(command === undefined ? {} : { command }),
      ...(args === undefined ? {} : { args }),
      ...(url === undefined ? {} : { url }),
      ...(envSecretRefs === undefined ? {} : { envSecretRefs }),
      ...(allowedStages === undefined ? {} : { allowedStages }),
    });
  }
  return result;
}

function parseBlockedTierList(
  tokens: readonly string[] | undefined,
  path: string,
  seen: Set<CapabilityTier>,
  target: CapabilityTier[],
  rejections: Rejection[],
): void {
  if (tokens === undefined) {
    return;
  }
  for (const token of tokens) {
    const tier = normalizeCapabilityTier(token);
    if (tier === undefined) {
      rejections.push({
        path,
        message: `Unknown capability tier "${token}"`,
        code: "invalid-enum",
      });
    } else if (!seen.has(tier)) {
      seen.add(tier);
      target.push(tier);
    }
  }
}

function parseBlockedCapabilityTiers(
  raw: Readonly<Record<string, unknown>>,
  rejections: Rejection[],
): readonly CapabilityTier[] {
  const blockedCapabilityTiers: CapabilityTier[] = [];
  const seen = new Set<CapabilityTier>();
  if (raw.policy !== undefined && !isPlainObject(raw.policy)) {
    rejections.push({
      path: "execution.policy",
      message: "Expected execution.policy to be an object",
      code: "invalid-object",
    });
  } else if (isPlainObject(raw.policy)) {
    const policyTiers = readOptionalStringArray(
      raw.policy,
      "blockedCapabilityTiers",
      "execution.policy",
      rejections,
    );
    parseBlockedTierList(
      policyTiers,
      "execution.policy.blockedCapabilityTiers",
      seen,
      blockedCapabilityTiers,
      rejections,
    );
  }
  const flatTiers = readOptionalStringArray(
    raw,
    "blockedCapabilityTiers",
    "execution",
    rejections,
  );
  parseBlockedTierList(
    flatTiers,
    "execution.blockedCapabilityTiers",
    seen,
    blockedCapabilityTiers,
    rejections,
  );
  return blockedCapabilityTiers;
}

function applyStageMap(
  rawMap: unknown,
  path: string,
  stages: Record<string, StageExecutionConfig>,
  rejections: Rejection[],
): void {
  if (!isPlainObject(rawMap)) {
    return;
  }
  for (const [stageId, value] of acceptedStageEntries(
    rawMap,
    path,
    rejections,
  )) {
    const canonicalId = normalizeStageKey(stageId);
    stages[canonicalId] = parseSingleExecutionStage(
      path,
      stageId,
      value,
      stages[canonicalId] ?? {},
      rejections,
    );
  }
}

/** Parse the `execution` architectural seam section (`execution.*`). */
export function parseExecutionSeam(
  raw: unknown,
  rejections: Rejection[],
): ResolvedAutomationConfig["execution"] {
  const defaults = DEFAULT_AUTOMATION_CONFIG.execution;
  if (raw === undefined) {
    return defaults;
  }
  if (!isPlainObject(raw)) {
    rejections.push({
      path: "execution",
      message: "Expected execution seam to be an object",
      code: "invalid-object",
    });
    return defaults;
  }
  const catalogRef =
    readOptionalString(raw, "catalogRef", "execution", rejections) ??
    defaults.catalogRef;
  const blockedCapabilityTiers = parseBlockedCapabilityTiers(raw, rejections);
  const defaultHarness =
    readOptionalEnum(
      raw,
      "defaultHarness",
      "execution",
      { allowed: HARNESS_SET, message: "Unknown harness id" },
      rejections,
    ) ?? defaults.defaultHarness;
  const harnessesRaw = readOptionalStringArray(
    raw,
    "harnesses",
    "execution",
    rejections,
  );
  const isHarnessId = (id: string): id is HarnessId =>
    HARNESS_SET.has(id as HarnessId);
  for (const id of harnessesRaw?.filter((h) => !isHarnessId(h)) ?? []) {
    rejections.push({
      path: "execution.harnesses",
      message: `Unknown harness id "${id}"`,
      code: "invalid-enum",
    });
  }
  const harnesses = harnessesRaw?.filter(isHarnessId) ?? defaults.harnesses;

  const stages = buildCanonicalExecutionStages(defaults.stages);
  if (raw.stageOverrides !== undefined && !isPlainObject(raw.stageOverrides)) {
    rejections.push({
      path: "execution.stageOverrides",
      message: "Expected execution.stageOverrides to be an object",
      code: "invalid-object",
    });
  } else {
    applyStageMap(
      raw.stageOverrides,
      "execution.stageOverrides",
      stages,
      rejections,
    );
  }
  applyStageMap(raw.stages, "execution.stages", stages, rejections);
  const promptOverrides = readStringMap(
    raw.promptOverrides,
    defaults.promptOverrides,
    "execution.promptOverrides",
    rejections,
  );

  return {
    catalogRef,
    blockedCapabilityTiers,
    defaultHarness,
    harnesses,
    mcpServers: parseMcpServerList(raw.mcpServers, rejections),
    stages,
    promptOverrides,
  };
}
