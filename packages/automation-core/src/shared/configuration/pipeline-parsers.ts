import {
  parseCodeqlChecksConfig,
  parsePrContractChecksConfig,
} from "./codeql-pr-contract-parsers.ts";
import { DEFAULT_AUTOMATION_CONFIG } from "./defaults.ts";
import { MUTATION_KEYS, parseMutationTestingConfig } from "./extension-stage-parsers.ts";
import { acceptsList, readEnumList, readOptionalStringArray } from "./list-readers.ts";
import { parseRunChecksConfig } from "./run-checks-parsers.ts";
import { parseStaticAnalysisChecksConfig } from "./static-analysis-parsers.ts";
import type { Rejection, ResolvedAutomationConfig } from "./types.ts";
import {
  acceptsObject,
  DEFAULT_THEN_APPLIES,
  type FieldReaders,
  isPlainObject,
  KEBAB_CASE,
  NON_EMPTY_TEXT,
  parseSection,
  readBoolean,
  readEnumValue,
  readInteger,
  readOptionalBoolean,
  readOptionalEnumValue,
  readOptionalString,
  readRequiredText,
  rejectUnknownKeys,
  unknownKeyMessage,
} from "./validators.ts";

const CHECKS_KEYS: ReadonlySet<string> = new Set([
  "languages",
  "tools",
  "staticAnalysis",
  "runChecks",
  "codeql",
  "prContract",
  "affectedTestCommand",
  "prePrCommand",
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
    "actionlint",
    "zizmor",
    "gitleaks",
    "ty",
    "hadolint",
    "yamllint",
    "tombi",
    "gdtoolkit",
    "sqruff",
    "complexipy",
    "check-jsonschema",
    "editorconfig-checker",
  ],
  label: "tool for agent runs",
  otherFix: "delete the entry if agent runs do not need it",
  notAFix: "switching a check on or off here, because this list only names what agent runs install",
};
const MUTATION_CHECK_KEYS: ReadonlySet<string> = new Set(MUTATION_KEYS);
const CUSTOM_CHECK_KEYS: ReadonlySet<string> = new Set(["id", "command", "mode", "paths"]);
const STATEFUL_VERIFICATION_KEYS: ReadonlySet<string> = new Set(["command", "mode", "seedFlag"]);
const REVIEWERS_KEYS: ReadonlySet<string> = new Set(["trustedBots"]);
const TELEMETRY_KEYS: ReadonlySet<string> = new Set([
  "otel",
  "stepSummary",
  "sink",
  "harnessProblemIssues",
]);
const HARNESS_PROBLEM_ISSUES_READERS: FieldReaders<
  ResolvedAutomationConfig["telemetry"]["harnessProblemIssues"]
> = {
  enabled: readBoolean,
  threshold: readInteger({ min: 1, max: 20 }),
  windowDays: readInteger({ min: 1, max: 30 }),
};
const PIPELINE_KEYS: ReadonlySet<string> = new Set(["executionMode", "stageOrder"]);
const BOT_LOGIN = {
  pattern: /^[A-Za-z0-9][A-Za-z0-9-]{0,63}(?:\[bot\])?$/u,
  description: "the login of a bot, such as renovate or renovate[bot]",
};
const EXECUTION_MODE_SPEC = {
  allowed: ["parallel", "sync"] as const,
  label: "execution mode",
  notAFix: DEFAULT_THEN_APPLIES,
};
const CUSTOM_CHECK_MODE_SPEC = {
  allowed: ["advisory", "enforcing"] as const,
  label: "custom check mode",
  notAFix: DEFAULT_THEN_APPLIES,
};
const REQUIRED_SETTING = "deleting it, because it is required here";
const STATEFUL_MODE_SPEC = {
  allowed: ["tui", "web", "api"] as const,
  label: "statefulVerification mode",
  notAFix: REQUIRED_SETTING,
};
const TELEMETRY_SINK_SPEC = {
  allowed: ["step-summary", "jsonl-artifact", "otlp-http"] as const,
  label: "telemetry sink",
  notAFix: DEFAULT_THEN_APPLIES,
};

function parseCustomChecks(
  raw: unknown,
  rejections: Rejection[],
): ResolvedAutomationConfig["checks"]["customChecks"] {
  if (raw === undefined) {
    return [];
  }
  if (!acceptsList(raw, "checks.customChecks", "custom checks", rejections)) return [];
  const parsed: {
    readonly id: string;
    readonly command: string;
    readonly mode?: "advisory" | "enforcing";
    readonly paths?: readonly string[];
  }[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const entry = raw[index];
    const path = `checks.customChecks[${index}]`;
    if (!acceptsObject(entry, path, "custom check", rejections)) continue;
    rejectUnknownKeys(entry, CUSTOM_CHECK_KEYS, path, rejections, "custom check property");
    const id = readRequiredText(entry.id, `${path}.id`, KEBAB_CASE, REQUIRED_SETTING, rejections);
    const command = readRequiredText(
      entry.command,
      `${path}.command`,
      NON_EMPTY_TEXT,
      REQUIRED_SETTING,
      rejections,
    );
    const mode = readOptionalEnumValue(
      entry.mode,
      `${path}.mode`,
      CUSTOM_CHECK_MODE_SPEC,
      rejections,
    );
    const paths = readOptionalStringArray(entry, "paths", path, rejections);
    if (id !== undefined && command !== undefined) {
      parsed.push({
        id,
        command: command.trim(),
        ...(mode === undefined ? {} : { mode }),
        ...(paths === undefined ? {} : { paths }),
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
  if (!acceptsObject(raw, "checks.statefulVerification", "statefulVerification", rejections))
    return undefined;
  rejectUnknownKeys(
    raw,
    STATEFUL_VERIFICATION_KEYS,
    "checks.statefulVerification",
    rejections,
    "statefulVerification property",
  );
  const command = readRequiredText(
    raw.command,
    "checks.statefulVerification.command",
    NON_EMPTY_TEXT,
    REQUIRED_SETTING,
    rejections,
  );
  const mode = readEnumValue(
    raw.mode,
    "checks.statefulVerification.mode",
    STATEFUL_MODE_SPEC,
    rejections,
  );
  const seedFlag = readOptionalString(raw, "seedFlag", "checks.statefulVerification", rejections);
  if (command === undefined || mode === undefined) return undefined;
  return { command: command.trim(), mode, ...(seedFlag === undefined ? {} : { seedFlag }) };
}

function parseChecksMutationSections(
  raw: Readonly<Record<string, unknown>>,
  rejections: Rejection[],
): Pick<ResolvedAutomationConfig["checks"], "mutation" | "mutationTesting"> {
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
  return {
    ...(mutation === undefined ? {} : { mutation }),
    ...(mutationTesting === undefined ? {} : { mutationTesting }),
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
  if (!acceptsObject(raw, "checks", "checks", rejections)) return defaults;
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
  const prePrCommand = readOptionalString(raw, "prePrCommand", "checks", rejections);
  const mutations = parseChecksMutationSections(raw, rejections);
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
    ...(prePrCommand === undefined ? {} : { prePrCommand }),
    ...mutations,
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
  if (!acceptsObject(raw, "reviewers", "reviewers", rejections)) return defaults;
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
  if (!acceptsObject(raw, "telemetry", "telemetry", rejections)) return defaults;
  rejectUnknownKeys(raw, TELEMETRY_KEYS, "telemetry", rejections, "telemetry property");
  const otel = readOptionalBoolean(raw, "otel", "telemetry", rejections) ?? defaults.otel;
  const stepSummary =
    readOptionalBoolean(raw, "stepSummary", "telemetry", rejections) ?? defaults.stepSummary;
  const sink =
    readOptionalEnumValue(raw.sink, "telemetry.sink", TELEMETRY_SINK_SPEC, rejections) ??
    defaults.sink;
  const harnessProblemIssues = {
    ...defaults.harnessProblemIssues,
    ...parseSection(
      raw.harnessProblemIssues,
      "telemetry.harnessProblemIssues",
      HARNESS_PROBLEM_ISSUES_READERS,
      (key) => unknownKeyMessage("harnessProblemIssues property", key),
      rejections,
    ),
  };
  return { otel, stepSummary, sink, harnessProblemIssues };
}

export function parsePipelineConfig(
  raw: unknown,
  rejections: Rejection[],
): ResolvedAutomationConfig["pipeline"] {
  const defaults = DEFAULT_AUTOMATION_CONFIG.pipeline;
  if (raw === undefined) {
    return defaults;
  }
  if (!acceptsObject(raw, "pipeline", "pipeline", rejections)) return defaults;
  rejectUnknownKeys(raw, PIPELINE_KEYS, "pipeline", rejections, "pipeline property");
  const executionMode =
    readOptionalEnumValue(
      raw.executionMode,
      "pipeline.executionMode",
      EXECUTION_MODE_SPEC,
      rejections,
    ) ?? defaults.executionMode;
  const stageOrder =
    readOptionalStringArray(raw, "stageOrder", "pipeline", rejections, { minItems: 1 }) ??
    defaults.stageOrder;

  return { executionMode, stageOrder };
}
