import {
  parseCodeqlChecksConfig,
  parsePrContractChecksConfig,
} from "./codeql-pr-contract-parsers.ts";
import { DEFAULT_AUTOMATION_CONFIG } from "./defaults.ts";
import { MUTATION_KEYS, parseMutationTestingConfig } from "./extension-stage-parsers.ts";
import { parseRunChecksConfig } from "./run-checks-parsers.ts";
import { parseStaticAnalysisChecksConfig } from "./static-analysis-parsers.ts";
import type { PipelineExecutionMode, Rejection, ResolvedAutomationConfig } from "./types.ts";
import {
  DEFAULT_THEN_APPLIES,
  isPlainObject,
  KEBAB_CASE,
  readEnumList,
  readOptionalBoolean,
  readOptionalEnum,
  readOptionalString,
  readOptionalStringArray,
  readShapedText,
  rejectUnknownKeys,
} from "./validators.ts";

const CHECKS_KEYS: ReadonlySet<string> = new Set([
  "languages",
  "tools",
  "staticAnalysis",
  "runChecks",
  "codeql",
  "prContract",
  "affectedTestCommand",
  "mutation",
  "mutationTesting",
  "ratchets",
  "customChecks",
  "statefulVerification",
]);
const LANGUAGE_SPEC = {
  allowed: [
    "shell",
    "javascript",
    "typescript",
    "python",
    "dotnet",
    "go",
    "powershell",
    "markdown",
    "yaml",
    "rust",
    "dockerfile",
    "toml",
  ],
  label: "language",
  notAFix: DEFAULT_THEN_APPLIES,
};
const AGENT_TOOL_SPEC = {
  allowed: [
    "shfmt",
    "typos",
    "ruff",
    "shellcheck",
    "zip",
    "markdownlint-cli2",
    "pyright",
    "pytest",
    "biome",
    "ast-grep",
    "golangci-lint",
    "osv-scanner",
    "knip",
    "vulture",
    "actionlint",
    "zizmor",
    "gitleaks",
    "ty",
    "hadolint",
    "yamllint",
    "tombi",
  ],
  label: "tool for agent runs",
  notAFix: "switching a check on or off here, because only checks.runChecks does that",
};
const MUTATION_CHECK_KEYS: ReadonlySet<string> = new Set(MUTATION_KEYS);
const CUSTOM_CHECK_KEYS: ReadonlySet<string> = new Set(["id", "command", "mode", "paths"]);
const STATEFUL_VERIFICATION_KEYS: ReadonlySet<string> = new Set(["command", "mode", "seedFlag"]);
const REVIEWERS_KEYS: ReadonlySet<string> = new Set(["trustedBots"]);
const TELEMETRY_KEYS: ReadonlySet<string> = new Set(["otel", "stepSummary", "sink"]);
const PIPELINE_KEYS: ReadonlySet<string> = new Set(["executionMode", "stageOrder"]);
const BOT_LOGIN = {
  pattern: /^[A-Za-z0-9][A-Za-z0-9-]{0,63}(?:\[bot\])?$/u,
  description: 'the login of a bot, with or without "[bot]" at its end',
};
const EXECUTION_MODES = new Set<PipelineExecutionMode>(["parallel", "sync"]);
const CUSTOM_CHECK_MODES = new Set<"advisory" | "enforcing">(["advisory", "enforcing"]);
const STATEFUL_MODES = new Set<"tui" | "web" | "api">(["tui", "web", "api"]);
const TELEMETRY_SINKS = new Set<"step-summary" | "jsonl-artifact" | "otlp-http">([
  "step-summary",
  "jsonl-artifact",
  "otlp-http",
]);

function parseCustomChecks(
  raw: unknown,
  rejections: Rejection[],
): ResolvedAutomationConfig["checks"]["customChecks"] {
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw)) {
    rejections.push({
      path: "checks.customChecks",
      message: "Expected array of custom check objects",
      code: "invalid-array",
    });
    return [];
  }
  const parsed: {
    readonly id: string;
    readonly command: string;
    readonly mode?: "advisory" | "enforcing";
    readonly paths?: readonly string[];
  }[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const entry = raw[index];
    const path = `checks.customChecks[${index}]`;
    if (!isPlainObject(entry)) {
      rejections.push({
        path,
        message: "Expected object",
        code: "invalid-object",
      });
      continue;
    }
    rejectUnknownKeys(entry, CUSTOM_CHECK_KEYS, path, rejections, "custom check property");
    const id = readShapedText(entry.id, `${path}.id`, KEBAB_CASE, rejections);
    const command = readOptionalString(entry, "command", path, rejections);
    const mode = readOptionalEnum(
      entry,
      "mode",
      path,
      {
        allowed: CUSTOM_CHECK_MODES,
        message: 'Expected "advisory" or "enforcing"',
      },
      rejections,
    );
    const paths = readOptionalStringArray(entry, "paths", path, rejections);
    if (id !== undefined && command !== undefined) {
      parsed.push({
        id,
        command,
        ...(mode === undefined ? {} : { mode }),
        ...(paths === undefined ? {} : { paths }),
      });
    } else {
      rejections.push({
        path,
        message: "Custom check requires non-empty id and command",
        code: "missing-required-field",
      });
    }
  }
  return parsed;
}

function parseStatefulVerification(
  raw: unknown,
  rejections: Rejection[],
): ResolvedAutomationConfig["checks"]["statefulVerification"] {
  if (raw === undefined) {
    return undefined;
  }
  if (!isPlainObject(raw)) {
    rejections.push({
      path: "checks.statefulVerification",
      message: "Expected statefulVerification object",
      code: "invalid-object",
    });
    return undefined;
  }
  rejectUnknownKeys(
    raw,
    STATEFUL_VERIFICATION_KEYS,
    "checks.statefulVerification",
    rejections,
    "statefulVerification property",
  );
  const command = readOptionalString(raw, "command", "checks.statefulVerification", rejections);
  const modeRaw = readOptionalString(raw, "mode", "checks.statefulVerification", rejections);
  const seedFlag = readOptionalString(raw, "seedFlag", "checks.statefulVerification", rejections);
  if (modeRaw === undefined || !STATEFUL_MODES.has(modeRaw as "tui" | "web" | "api")) {
    rejections.push({
      path: "checks.statefulVerification.mode",
      message: 'Expected mode to be "tui", "web", or "api"',
      code: "invalid-enum",
    });
    return undefined;
  }
  if (command === undefined) {
    rejections.push({
      path: "checks.statefulVerification.command",
      message: "statefulVerification requires non-empty command",
      code: "missing-required-field",
    });
    return undefined;
  }
  return {
    command,
    mode: modeRaw as "tui" | "web" | "api",
    ...(seedFlag === undefined ? {} : { seedFlag }),
  };
}

export function parseChecksConfig(
  raw: unknown,
  rejections: Rejection[],
): ResolvedAutomationConfig["checks"] {
  const defaults = DEFAULT_AUTOMATION_CONFIG.checks;
  if (raw === undefined) {
    return defaults;
  }
  if (!isPlainObject(raw)) {
    rejections.push({
      path: "checks",
      message: "Expected checks to be an object",
      code: "invalid-object",
    });
    return defaults;
  }
  rejectUnknownKeys(raw, CHECKS_KEYS, "checks", rejections, "checks property");
  const languages =
    readEnumList(raw.languages, "checks.languages", LANGUAGE_SPEC, rejections) ??
    defaults.languages;
  const tools =
    readEnumList(raw.tools, "checks.tools", AGENT_TOOL_SPEC, rejections) ?? defaults.tools;
  const staticAnalysis = parseStaticAnalysisChecksConfig(raw.staticAnalysis, rejections);
  const runChecks = parseRunChecksConfig(raw.runChecks, rejections);
  const codeql = parseCodeqlChecksConfig(raw.codeql, rejections);
  const prContract = parsePrContractChecksConfig(raw.prContract, rejections);
  const affectedTestCommand = readOptionalString(raw, "affectedTestCommand", "checks", rejections);
  for (const section of ["mutation", "mutationTesting"] as const) {
    const settings = raw[section];
    if (isPlainObject(settings)) {
      rejectUnknownKeys(
        settings,
        MUTATION_CHECK_KEYS,
        `checks.${section}`,
        rejections,
        "mutation property",
      );
    }
  }
  const mutation = parseMutationTestingConfig(raw.mutation, "checks.mutation", rejections);
  const mutationTesting = parseMutationTestingConfig(
    raw.mutationTesting,
    "checks.mutationTesting",
    rejections,
    mutation,
  );
  const customChecks = parseCustomChecks(raw.customChecks, rejections);
  const statefulVerification = parseStatefulVerification(raw.statefulVerification, rejections);

  return {
    languages,
    tools,
    ...(staticAnalysis === undefined ? {} : { staticAnalysis }),
    ...(runChecks === undefined ? {} : { runChecks }),
    ...(codeql === undefined ? {} : { codeql }),
    ...(prContract === undefined ? {} : { prContract }),
    ...(affectedTestCommand === undefined ? {} : { affectedTestCommand }),
    ...(mutation === undefined ? {} : { mutation }),
    ...(mutationTesting === undefined ? {} : { mutationTesting }),
    customChecks,
    ...(statefulVerification === undefined ? {} : { statefulVerification }),
  };
}

export function parseReviewersConfig(
  raw: unknown,
  rejections: Rejection[],
): ResolvedAutomationConfig["reviewers"] {
  const defaults = DEFAULT_AUTOMATION_CONFIG.reviewers;
  if (raw === undefined) {
    return defaults;
  }
  if (!isPlainObject(raw)) {
    rejections.push({
      path: "reviewers",
      message: "Expected reviewers to be an object",
      code: "invalid-object",
    });
    return defaults;
  }
  rejectUnknownKeys(raw, REVIEWERS_KEYS, "reviewers", rejections, "reviewers property");
  const trustedBots =
    readOptionalStringArray(raw, "trustedBots", "reviewers", rejections, { item: BOT_LOGIN }) ??
    defaults.trustedBots;
  return { trustedBots };
}

export function parseTelemetryConfig(
  raw: unknown,
  rejections: Rejection[],
): ResolvedAutomationConfig["telemetry"] {
  const defaults = DEFAULT_AUTOMATION_CONFIG.telemetry;
  if (raw === undefined) {
    return defaults;
  }
  if (!isPlainObject(raw)) {
    rejections.push({
      path: "telemetry",
      message: "Expected telemetry to be an object",
      code: "invalid-object",
    });
    return defaults;
  }
  rejectUnknownKeys(raw, TELEMETRY_KEYS, "telemetry", rejections, "telemetry property");
  const otel = readOptionalBoolean(raw, "otel", "telemetry", rejections) ?? defaults.otel;
  const stepSummary =
    readOptionalBoolean(raw, "stepSummary", "telemetry", rejections) ?? defaults.stepSummary;
  const sink =
    readOptionalEnum(
      raw,
      "sink",
      "telemetry",
      {
        allowed: TELEMETRY_SINKS,
        message: 'Expected "step-summary", "jsonl-artifact", or "otlp-http"',
      },
      rejections,
    ) ?? defaults.sink;
  return { otel, stepSummary, sink };
}

export function parsePipelineConfig(
  raw: unknown,
  rejections: Rejection[],
): ResolvedAutomationConfig["pipeline"] {
  const defaults = DEFAULT_AUTOMATION_CONFIG.pipeline;
  if (raw === undefined) {
    return defaults;
  }
  if (!isPlainObject(raw)) {
    rejections.push({
      path: "pipeline",
      message: "Expected pipeline to be an object",
      code: "invalid-object",
    });
    return defaults;
  }
  rejectUnknownKeys(raw, PIPELINE_KEYS, "pipeline", rejections, "pipeline property");
  const executionMode =
    readOptionalEnum(
      raw,
      "executionMode",
      "pipeline",
      { allowed: EXECUTION_MODES, message: 'Expected "parallel" or "sync"' },
      rejections,
    ) ?? defaults.executionMode;
  const stageOrder =
    readOptionalStringArray(raw, "stageOrder", "pipeline", rejections, { minItems: 1 }) ??
    defaults.stageOrder;

  return {
    executionMode,
    stageOrder,
  };
}
