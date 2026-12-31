import { DEFAULT_AUTOMATION_CONFIG } from "./defaults.ts";
import {
  acceptsList,
  LIST_OF_TEXTS,
  readEnumList,
  readOptionalStringArray,
} from "./list-readers.ts";
import {
  acceptedStageEntries,
  buildCanonicalExecutionStages,
  normalizeStageKey,
} from "./stage-normalization.ts";
import { HARNESS_SPEC, parseSingleExecutionStage } from "./stage-parsers.ts";
import type {
  ConfigWarning,
  HarnessSettings,
  McpServerConfig,
  Rejection,
  ResolvedAutomationConfig,
  StageExecutionConfig,
} from "./types.ts";
import {
  acceptsObject,
  definedOptions,
  isAddress,
  KEBAB_CASE,
  readEnumValue,
  readOptionalEnumValue,
  readOptionalInteger,
  readOptionalString,
  readRequiredText,
  rejectFound,
  rejectKeysOutside,
  rejectUnknownKeys,
  unknownKeyMessage,
} from "./validators.ts";

const EXECUTION_KEYS: ReadonlySet<string> = new Set([
  "defaultHarness",
  "harnesses",
  "harnessSettings",
  "mcpServers",
  "stages",
  "stageOverrides",
] satisfies (keyof ResolvedAutomationConfig["execution"] | "stageOverrides")[]);

const HARNESSES_WITH_SETTINGS: ReadonlySet<string> = new Set([
  "claude-code",
] satisfies (keyof HarnessSettings)[]);

const CLAUDE_CODE_KEYS: ReadonlySet<string> = new Set(["maxSubagents"] satisfies (keyof NonNullable<
  HarnessSettings["claude-code"]
>)[]);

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
  description: "the name of a secret in capital letters, such as API_TOKEN",
};

function readServerArguments(
  value: unknown,
  path: string,
  rejections: Rejection[],
): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) return value;
  return rejectFound(
    value,
    path,
    { ...LIST_OF_TEXTS, notAFix: "all arguments in one text" },
    rejections,
  );
}

function readServerUrl(value: unknown, path: string, rejections: Rejection[]): string | undefined {
  if (value === undefined) return undefined;
  if (isAddress(value)) return value;
  return rejectFound(
    value,
    path,
    {
      expected: "a full address",
      fix: "write it with its scheme, such as https://example.com/mcp",
      notAFix: "only the host name",
      code: "invalid-url",
    },
    rejections,
  );
}

function parseMcpServerList(raw: unknown, rejections: Rejection[]): readonly McpServerConfig[] {
  if (raw === undefined) {
    return DEFAULT_AUTOMATION_CONFIG.execution.mcpServers;
  }
  if (!acceptsList(raw, "execution.mcpServers", "MCP servers", rejections)) return [];
  const result: McpServerConfig[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    const path = `execution.mcpServers[${i}]`;
    if (!acceptsObject(item, path, "MCP server", rejections)) continue;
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
      ...definedOptions({ command, args, url, envSecretRefs, allowedStages }),
    });
  }
  return result;
}

const harnessWithoutSettingsMessage = (key: string): string =>
  HARNESS_SPEC.allowed.some((harness) => harness === key)
    ? `The harness "${key}" has no settings, because only claude-code can start subagents here. Fix: delete this entry. Not a fix: giving it the settings of claude-code`
    : unknownKeyMessage("harness", key);

function parseHarnessSettings(raw: unknown, rejections: Rejection[]): HarnessSettings {
  const path = "execution.harnessSettings";
  if (raw === undefined || !acceptsObject(raw, path, "harness settings", rejections)) {
    return DEFAULT_AUTOMATION_CONFIG.execution.harnessSettings;
  }
  rejectKeysOutside(raw, HARNESSES_WITH_SETTINGS, path, rejections, harnessWithoutSettingsMessage);
  const claudeCode = raw["claude-code"];
  const claudePath = `${path}.claude-code`;
  if (
    claudeCode === undefined ||
    !acceptsObject(claudeCode, claudePath, "claude-code settings", rejections)
  ) {
    return {};
  }
  rejectUnknownKeys(claudeCode, CLAUDE_CODE_KEYS, claudePath, rejections, "claude-code setting");
  return {
    "claude-code": definedOptions({
      maxSubagents: readOptionalInteger(claudeCode, "maxSubagents", claudePath, rejections, {
        min: 1,
        max: 256,
      }),
    }),
  };
}

function applyStageMap(params: {
  readonly rawMap: unknown;
  readonly path: string;
  readonly stages: Record<string, StageExecutionConfig>;
  readonly rejections: Rejection[];
  readonly warnings: ConfigWarning[];
}): void {
  const { rawMap, path, stages, rejections, warnings } = params;
  if (rawMap === undefined) {
    return;
  }
  if (!acceptsObject(rawMap, path, path, rejections)) return;
  for (const [stageId, value] of acceptedStageEntries(rawMap, path, rejections)) {
    const canonicalId = normalizeStageKey(stageId);
    stages[canonicalId] = parseSingleExecutionStage({
      mapPath: path,
      stageId,
      rawStage: value,
      base: stages[canonicalId] ?? {},
      rejections,
      warnings,
    });
  }
}

export function parseExecutionSeam(
  raw: unknown,
  rejections: Rejection[],
  warnings: ConfigWarning[] = [],
): ResolvedAutomationConfig["execution"] {
  const defaults = DEFAULT_AUTOMATION_CONFIG.execution;
  if (raw === undefined) {
    return defaults;
  }
  if (!acceptsObject(raw, "execution", "execution", rejections)) return defaults;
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
  applyStageMap({
    rawMap: raw.stageOverrides,
    path: "execution.stageOverrides",
    stages,
    rejections,
    warnings,
  });
  applyStageMap({ rawMap: raw.stages, path: "execution.stages", stages, rejections, warnings });

  return {
    defaultHarness,
    harnesses,
    harnessSettings: parseHarnessSettings(raw.harnessSettings, rejections),
    mcpServers: parseMcpServerList(raw.mcpServers, rejections),
    stages,
  };
}
