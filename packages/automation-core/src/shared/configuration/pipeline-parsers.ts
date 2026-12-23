import {
  parseCodeqlChecksConfig,
  parsePrContractChecksConfig,
} from "./codeql-pr-contract-parsers.ts";
import { DEFAULT_AUTOMATION_CONFIG } from "./defaults.ts";
import { parseMutationTestingConfig } from "./extension-stage-parsers.ts";
import { parseRatchetConfig } from "./ratchet-parsers.ts";
import { parseRunChecksConfig } from "./run-checks-parsers.ts";
import { parseStaticAnalysisChecksConfig } from "./static-analysis-parsers.ts";
import type {
  PipelineExecutionMode,
  Rejection,
  ResolvedAutomationConfig,
} from "./types.ts";
import {
  DEFAULT_THEN_APPLIES,
  isPlainObject,
  readOptionalBoolean,
  readOptionalEnum,
  readOptionalString,
  readOptionalStringArray,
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
const EXECUTION_MODES = new Set<PipelineExecutionMode>(["parallel", "sync"]);
const CUSTOM_CHECK_MODES = new Set<"advisory" | "enforcing">([
  "advisory",
  "enforcing",
]);
const STATEFUL_MODES = new Set<"tui" | "web" | "api">(["tui", "web", "api"]);
const TELEMETRY_SINKS = new Set<
  "step-summary" | "jsonl-artifact" | "otlp-http"
>(["step-summary", "jsonl-artifact", "otlp-http"]);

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
    const id = readOptionalString(entry, "id", path, rejections);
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
  const command = readOptionalString(
    raw,
    "command",
    "checks.statefulVerification",
    rejections,
  );
  const modeRaw = readOptionalString(
    raw,
    "mode",
    "checks.statefulVerification",
    rejections,
  );
  const seedFlag = readOptionalString(
    raw,
    "seedFlag",
    "checks.statefulVerification",
    rejections,
  );
  if (
    modeRaw === undefined ||
    !STATEFUL_MODES.has(modeRaw as "tui" | "web" | "api")
  ) {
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

/** Parse repository check configuration including customChecks and statefulVerification. */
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
    readOptionalStringArray(raw, "languages", "checks", rejections) ??
    defaults.languages;
  const tools =
    readOptionalStringArray(
      raw,
      "tools",
      "checks",
      rejections,
      `Expected a list of tool names, such as ["biome"]. Fix: list the tools that agent lanes install, and switch checks on or off in checks.runChecks. Not a fix: ${DEFAULT_THEN_APPLIES}`,
    ) ?? defaults.tools;
  const staticAnalysis = parseStaticAnalysisChecksConfig(
    raw.staticAnalysis,
    rejections,
  );
  const runChecks = parseRunChecksConfig(raw.runChecks, rejections);
  const codeql = parseCodeqlChecksConfig(raw.codeql, rejections);
  const prContract = parsePrContractChecksConfig(raw.prContract, rejections);
  const affectedTestCommand = readOptionalString(
    raw,
    "affectedTestCommand",
    "checks",
    rejections,
  );
  const mutation = parseMutationTestingConfig(
    raw.mutation,
    "checks.mutation",
    rejections,
  );
  const mutationTesting = parseMutationTestingConfig(
    raw.mutationTesting,
    "checks.mutationTesting",
    rejections,
    mutation,
  );
  const ratchets = parseRatchetConfig(raw.ratchets, rejections);
  const customChecks = parseCustomChecks(raw.customChecks, rejections);
  const statefulVerification = parseStatefulVerification(
    raw.statefulVerification,
    rejections,
  );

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
    ratchets,
    customChecks,
    ...(statefulVerification === undefined ? {} : { statefulVerification }),
  };
}

/** Parse reviewer policy configuration (`reviewers.*`). */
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
  const trustedBots =
    readOptionalStringArray(raw, "trustedBots", "reviewers", rejections) ??
    defaults.trustedBots;
  return { trustedBots };
}

/** Parse telemetry switches (`telemetry.*`). */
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
  const otel =
    readOptionalBoolean(raw, "otel", "telemetry", rejections) ?? defaults.otel;
  const stepSummary =
    readOptionalBoolean(raw, "stepSummary", "telemetry", rejections) ??
    defaults.stepSummary;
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

/** Parse PR review pipeline configuration (`pipeline.*`). */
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
  const executionMode =
    readOptionalEnum(
      raw,
      "executionMode",
      "pipeline",
      { allowed: EXECUTION_MODES, message: 'Expected "parallel" or "sync"' },
      rejections,
    ) ?? defaults.executionMode;
  const stageOrder =
    readOptionalStringArray(raw, "stageOrder", "pipeline", rejections) ??
    defaults.stageOrder;

  return {
    executionMode,
    stageOrder,
  };
}
