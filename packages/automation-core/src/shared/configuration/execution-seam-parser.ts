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
  ClaudeCodeEnvironment,
  ClaudeCodeSettings,
  ConfigWarning,
  HarnessSettings,
  McpServerConfig,
  Rejection,
  ResolvedAutomationConfig,
  StageExecutionConfig,
} from "./types.ts";
import {
  acceptsObject,
  DEFAULT_THEN_APPLIES,
  definedOptions,
  type FieldReader,
  type FieldReaders,
  isAddress,
  KEBAB_CASE,
  parseSection,
  readEnumValue,
  readOneOf,
  readOptionalEnumValue,
  readOptionalString,
  readRequiredText,
  readWhen,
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

const digitsReader = (pattern: RegExp, expected: string): FieldReader<string> =>
  readWhen((value): value is string => typeof value === "string" && pattern.test(value), {
    expected,
    fix: 'write its digits in quotes, such as "12"',
    notAFix: DEFAULT_THEN_APPLIES,
    code: "invalid-string",
  });

const CLAUDE_CODE_ENV_READERS: FieldReaders<ClaudeCodeEnvironment> = {
  CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: digitsReader(
    /^[1-9][0-9]*$/u,
    "a whole number of 1 or more as text",
  ),
  CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS: digitsReader(
    /^(?:[1-9][0-9]?|1[0-9]{2}|2[0-4][0-9]|25[0-6])$/u,
    "a whole number from 1 to 256 as text",
  ),
};

const refusedSettingMessage = (key: string): string =>
  `The Claude Code setting "${key}" is refused, because a repository may set only workflowSizeGuideline and, in env, ${Object.keys(CLAUDE_CODE_ENV_READERS).join(" and ")}. Fix: delete it. Not a fix: moving it elsewhere in the file`;

const CLAUDE_CODE_READERS: FieldReaders<ClaudeCodeSettings> = {
  env: (value, path, rejections) =>
    parseSection(value, path, CLAUDE_CODE_ENV_READERS, refusedSettingMessage, rejections),
  workflowSizeGuideline: readOneOf(["unrestricted", "small", "medium", "large"]),
};

const MCP_SERVER_KEYS: ReadonlySet<string> = new Set([
  "name",
  "transport",
  "command",
  "args",
  "url",
  "envSecretRefs",
  "headers",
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

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;

function refersOnlyTo(value: string, names: readonly string[]): boolean {
  return value
    .split(`\${`)
    .slice(1)
    .every((rest) => rest.includes("}") && names.includes(rest.slice(0, rest.indexOf("}"))));
}

function readHeaderValue(
  value: unknown,
  path: string,
  secretNames: readonly string[],
  rejections: Rejection[],
): string | undefined {
  const reject = (expected: string, fix: string, notAFix: string) =>
    rejectFound(value, path, { expected, fix, notAFix, code: "invalid-header" }, rejections);
  if (typeof value !== "string") {
    return reject("text", "write the value in quotes", "deleting a header that the server needs");
  }
  if (/[\r\n]/u.test(value)) {
    return reject("text on one line", "remove the line break", "writing a second header into it");
  }
  if (!refersOnlyTo(value, secretNames)) {
    return reject(
      `each \${NAME} to name a secret that envSecretRefs lists`,
      "add the name to envSecretRefs of this server, or correct the reference",
      "writing the secret itself into the file",
    );
  }
  return value;
}

function readServerHeaders(
  value: unknown,
  path: string,
  server: {
    readonly transport: McpServerConfig["transport"];
    readonly secretNames: readonly string[];
  },
  rejections: Rejection[],
): McpServerConfig["headers"] {
  if (value === undefined) return undefined;
  if (server.transport === "stdio") {
    return rejectFound(
      value,
      path,
      {
        expected: "no headers on a stdio server",
        fix: "delete headers, because a stdio server reads its secrets from the environment",
        notAFix: "changing the transport of a server that runs as a command",
        code: "invalid-header",
      },
      rejections,
    );
  }
  if (!acceptsObject(value, path, "headers", rejections)) return undefined;
  const headers: [string, string][] = [];
  for (const [name, raw] of Object.entries(value)) {
    if (!HEADER_NAME.test(name)) {
      rejectFound(
        name,
        path,
        {
          expected: "a header name, such as Authorization",
          fix: "write only the name before the colon, and the rest as its value",
          notAFix: "deleting a header that the server needs",
          code: "invalid-header",
        },
        rejections,
      );
      continue;
    }
    const text = readHeaderValue(raw, `${path}.${name}`, server.secretNames, rejections);
    if (text !== undefined) headers.push([name, text]);
  }
  return Object.fromEntries(headers);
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
    const headers = readServerHeaders(
      item.headers,
      `${path}.headers`,
      { transport, secretNames: envSecretRefs ?? [] },
      rejections,
    );
    const allowedStages = readOptionalStringArray(item, "allowedStages", path, rejections);
    result.push({
      name,
      transport,
      ...definedOptions({ command, args, url, envSecretRefs, headers, allowedStages }),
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
  return definedOptions({
    "claude-code": parseSection(
      raw["claude-code"],
      `${path}.claude-code`,
      CLAUDE_CODE_READERS,
      refusedSettingMessage,
      rejections,
    ),
  });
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
