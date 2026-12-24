import { DEFAULT_AUTOMATION_CONFIG } from "./defaults.ts";
import { readStringMap } from "./seam-parsers.ts";
import {
  acceptedStageEntries,
  buildCanonicalExecutionStages,
  normalizeStageKey,
} from "./stage-normalization.ts";
import { HARNESS_SPEC, parseSingleExecutionStage } from "./stage-parsers.ts";
import type {
  McpServerConfig,
  Rejection,
  ResolvedAutomationConfig,
  StageExecutionConfig,
} from "./types.ts";
import {
  isAddress,
  isPlainObject,
  KEBAB_CASE,
  readEnumList,
  readEnumValue,
  readOptionalEnumValue,
  readOptionalString,
  readOptionalStringArray,
  readRequiredText,
  rejectUnknownKeys,
} from "./validators.ts";

const EXECUTION_KEYS: ReadonlySet<string> = new Set([
  "defaultHarness",
  "harnesses",
  "mcpServers",
  "stages",
  "stageOverrides",
  "promptOverrides",
] satisfies (keyof ResolvedAutomationConfig["execution"] | "stageOverrides")[]);

const MCP_SERVER_KEYS: ReadonlySet<string> = new Set([
  "name",
  "transport",
  "command",
  "args",
  "url",
  "envSecretRefs",
  "allowedStages",
] satisfies (keyof McpServerConfig)[]);

const EVERY_SERVER_NEEDS_ONE = "deleting it, because every server needs one";

const TRANSPORT_SPEC = {
  allowed: ["stdio", "http", "sse"] as const,
  label: "transport",
  notAFix: EVERY_SERVER_NEEDS_ONE,
};

const SECRET_NAME = {
  pattern: /^[A-Z][A-Z0-9_]*$/u,
  description: 'a secret name in upper-case letters, digits and "_"',
};

function readServerArguments(
  value: unknown,
  path: string,
  rejections: Rejection[],
): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) return value;
  rejections.push({
    path,
    message:
      "Expected a list of texts. Fix: write each argument as text inside one pair of square brackets. Not a fix: all arguments in one text",
    code: "invalid-string-array",
  });
  return undefined;
}

function readServerUrl(value: unknown, path: string, rejections: Rejection[]): string | undefined {
  if (value === undefined) return undefined;
  if (isAddress(value)) return value;
  rejections.push({
    path,
    message:
      "Expected a full address. Fix: write it with its scheme, such as https://example.com/mcp. Not a fix: only the host name",
    code: "invalid-url",
  });
  return undefined;
}

function parseMcpServerList(raw: unknown, rejections: Rejection[]): readonly McpServerConfig[] {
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
    rejectUnknownKeys(item, MCP_SERVER_KEYS, path, rejections, "MCP server property");
    const name = readRequiredText(
      item.name,
      `${path}.name`,
      KEBAB_CASE,
      EVERY_SERVER_NEEDS_ONE,
      rejections,
    );
    const transport = readEnumValue(
      item.transport,
      `${path}.transport`,
      TRANSPORT_SPEC,
      rejections,
    );
    if (name === undefined || transport === undefined) continue;
    const command = readOptionalString(item, "command", path, rejections);
    const args = readServerArguments(item.args, `${path}.args`, rejections);
    const url = readServerUrl(item.url, `${path}.url`, rejections);
    const envSecretRefs = readOptionalStringArray(item, "envSecretRefs", path, rejections, {
      item: SECRET_NAME,
    });
    const allowedStages = readOptionalStringArray(item, "allowedStages", path, rejections);
    result.push({
      name,
      transport,
      ...(command === undefined ? {} : { command }),
      ...(args === undefined ? {} : { args }),
      ...(url === undefined ? {} : { url }),
      ...(envSecretRefs === undefined ? {} : { envSecretRefs }),
      ...(allowedStages === undefined ? {} : { allowedStages }),
    });
  }
  return result;
}

function applyStageMap(
  rawMap: unknown,
  path: string,
  stages: Record<string, StageExecutionConfig>,
  rejections: Rejection[],
): void {
  if (rawMap === undefined) {
    return;
  }
  if (!isPlainObject(rawMap)) {
    rejections.push({
      path,
      message: `Expected ${path} to be an object`,
      code: "invalid-object",
    });
    return;
  }
  for (const [stageId, value] of acceptedStageEntries(rawMap, path, rejections)) {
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
  rejectUnknownKeys(raw, EXECUTION_KEYS, "execution", rejections, "execution property");
  const defaultHarness =
    readOptionalEnumValue(
      raw.defaultHarness,
      "execution.defaultHarness",
      HARNESS_SPEC,
      rejections,
    ) ?? defaults.defaultHarness;
  const harnesses =
    readEnumList(raw.harnesses, "execution.harnesses", HARNESS_SPEC, rejections) ??
    defaults.harnesses;

  const stages = buildCanonicalExecutionStages(defaults.stages);
  applyStageMap(raw.stageOverrides, "execution.stageOverrides", stages, rejections);
  applyStageMap(raw.stages, "execution.stages", stages, rejections);
  const promptOverrides = readStringMap(
    raw.promptOverrides,
    defaults.promptOverrides,
    "execution.promptOverrides",
    rejections,
  );

  return {
    defaultHarness,
    harnesses,
    mcpServers: parseMcpServerList(raw.mcpServers, rejections),
    stages,
    promptOverrides,
  };
}
