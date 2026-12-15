import { normalizeCapabilityTier } from "./catalog.ts";
import { DEFAULT_AUTOMATION_CONFIG } from "./defaults.ts";
import {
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
  readOptionalString,
  readOptionalStringArray,
} from "./validators.ts";

const HARNESS_SET = new Set<HarnessId>([
  "claude-code",
  "codex-cli",
  "gemini-cli",
  "opencode",
  "openai-compatible-http",
]);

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
  stages: Record<string, StageExecutionConfig>,
  rejections: Rejection[],
): void {
  if (!isPlainObject(rawMap)) {
    return;
  }
  for (const [stageId, value] of Object.entries(rawMap)) {
    const canonicalId = normalizeStageKey(stageId);
    stages[canonicalId] = parseSingleExecutionStage(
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
  const defaultHarnessRaw = readOptionalString(
    raw,
    "defaultHarness",
    "execution",
    rejections,
  );
  let defaultHarness = defaults.defaultHarness;
  if (defaultHarnessRaw !== undefined) {
    if (HARNESS_SET.has(defaultHarnessRaw as HarnessId)) {
      defaultHarness = defaultHarnessRaw as HarnessId;
    } else {
      rejections.push({
        path: "execution.defaultHarness",
        message: "Unknown harness id",
        code: "invalid-enum",
      });
    }
  }
  const harnessesRaw = readOptionalStringArray(
    raw,
    "harnesses",
    "execution",
    rejections,
  );
  const harnesses =
    harnessesRaw === undefined
      ? defaults.harnesses
      : harnessesRaw.filter((h): h is HarnessId =>
          HARNESS_SET.has(h as HarnessId),
        );

  const stages = buildCanonicalExecutionStages(defaults.stages);
  if (raw.stageOverrides !== undefined && !isPlainObject(raw.stageOverrides)) {
    rejections.push({
      path: "execution.stageOverrides",
      message: "Expected execution.stageOverrides to be an object",
      code: "invalid-object",
    });
  } else {
    applyStageMap(raw.stageOverrides, stages, rejections);
  }
  applyStageMap(raw.stages, stages, rejections);
  const promptOverrides: Record<string, string> = {};
  if (isPlainObject(raw.promptOverrides)) {
    for (const [k, v] of Object.entries(raw.promptOverrides)) {
      if (typeof v === "string") {
        promptOverrides[k] = v;
      }
    }
  }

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
