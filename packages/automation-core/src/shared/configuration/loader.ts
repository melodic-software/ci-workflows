import { parseAdmissionConfig } from "./admission-parsers.ts";
import {
  parseConwipWatermarks,
  parseInvestigationConfig,
} from "./conwip-parsers.ts";
import {
  DEFAULT_AUTOMATION_CONFIG,
  DEFAULT_CONFIG_PATH,
  LEGACY_FACTORY_CONFIG_PATH,
} from "./defaults.ts";
import { parseExecutionSeam } from "./execution-seam-parser.ts";
import {
  parseChecksConfig,
  parsePipelineConfig,
  parseReviewersConfig,
  parseTelemetryConfig,
} from "./pipeline-parsers.ts";
import {
  parseComputeSeam,
  parseDependabotSection,
  parseSecretsSeam,
  parseWorkTrackingSeam,
} from "./seam-parsers.ts";
import { parseSimplifyConfig } from "./simplify-parsers.ts";
import { parseStageConfigurations } from "./stage-parsers.ts";
import {
  type EffectiveSwitches,
  resolveEffectiveSwitches,
} from "./switches.ts";
import type {
  ConfigWarning,
  Rejection,
  ResolvedAutomationConfig,
} from "./types.ts";
import {
  ConfigValidationError,
  isPlainObject,
  validateRawRootObject,
} from "./validators.ts";

const KNOWN_TOP_LEVEL_KEYS = new Set([
  "$schema",
  "schemaVersion",
  "policy",
  "secrets",
  "workTracking",
  "compute",
  "checks",
  "execution",
  "stages",
  "pipeline",
  "capabilities",
  "workAdmission",
  "investigation",
  "implementation",
  "simplification",
  "telemetry",
  "dependabot",
  "reviewers",
]);

export type ConfigSourceFormat = "automation" | "factory";

export interface LoadConfigInput {
  readonly raw?: unknown;
  readonly jsonText?: string;
  readonly sourcePath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly strict?: boolean;
}

export type ConfigLoadResult =
  | {
      readonly ok: true;
      readonly config: ResolvedAutomationConfig;
      readonly warnings: readonly ConfigWarning[];
      readonly sourceFormat: ConfigSourceFormat;
      readonly switches: EffectiveSwitches;
    }
  | {
      readonly ok: false;
      readonly rejections: readonly Rejection[];
      readonly warnings: readonly ConfigWarning[];
      readonly sourceFormat: ConfigSourceFormat;
    };

function inferSourceFormat(
  sourcePath: string | undefined,
  rawObj: Readonly<Record<string, unknown>> | undefined,
): ConfigSourceFormat {
  if (sourcePath?.endsWith(LEGACY_FACTORY_CONFIG_PATH)) {
    return "factory";
  }
  if (
    rawObj !== undefined &&
    ("conveyor" in rawObj || "intake" in rawObj || "lanes" in rawObj)
  ) {
    return "factory";
  }
  return "automation";
}

function collectVendorExtensions(
  rawObj: Readonly<Record<string, unknown>>,
  legacyMode: boolean,
  rejections: Rejection[],
): Readonly<Record<string, unknown>> {
  const extensions: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawObj)) {
    if (key.startsWith("x-")) {
      extensions[key] = value;
      continue;
    }
    if (!KNOWN_TOP_LEVEL_KEYS.has(key) && !legacyMode) {
      rejections.push({
        path: key,
        message: `Unknown top-level key "${key}" (prefix vendor extensions with "x-")`,
        code: "unknown-top-level-key",
      });
    }
  }
  return extensions;
}

function decodeRawInput(
  input: LoadConfigInput | Readonly<Record<string, unknown>> | string,
  rejections: Rejection[],
): {
  readonly raw: unknown;
  readonly options: LoadConfigInput;
} {
  if (typeof input === "string") {
    try {
      return { raw: JSON.parse(input), options: { jsonText: input } };
    } catch (error) {
      rejections.push({
        path: "$",
        message: `Invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
        code: "invalid-json",
      });
      return { raw: undefined, options: {} };
    }
  }
  if (
    isPlainObject(input) &&
    !("raw" in input) &&
    !("jsonText" in input) &&
    !("sourcePath" in input) &&
    !("env" in input) &&
    !("strict" in input)
  ) {
    return { raw: input, options: { raw: input } };
  }
  const opts = input as LoadConfigInput;
  if (opts.jsonText !== undefined) {
    try {
      return { raw: JSON.parse(opts.jsonText), options: opts };
    } catch (error) {
      rejections.push({
        path: "$",
        message: `Invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
        code: "invalid-json",
      });
      return { raw: undefined, options: opts };
    }
  }
  return { raw: opts.raw ?? {}, options: opts };
}

/**
 * Parse canonical `automation.json` or Wave 1-2 `.factory.json` cleanly
 * without side effects or I/O.
 */
export function parseAutomationConfig(
  input: LoadConfigInput | Readonly<Record<string, unknown>> | string = {},
): ConfigLoadResult {
  const rejections: Rejection[] = [];
  const warnings: ConfigWarning[] = [];
  const decoded = decodeRawInput(input, rejections);
  if (rejections.length > 0) {
    return { ok: false, rejections, warnings, sourceFormat: "automation" };
  }
  const rawObj = isPlainObject(decoded.raw) ? decoded.raw : undefined;
  const sourceFormat = inferSourceFormat(decoded.options.sourcePath, rawObj);
  const legacyMode =
    sourceFormat === "factory" && !(decoded.options.strict ?? false);
  const switches = resolveEffectiveSwitches(decoded.options.env ?? {});

  if (!validateRawRootObject(decoded.raw, rejections)) {
    return { ok: false, rejections, warnings, sourceFormat };
  }
  if ((decoded.options.strict ?? false) && sourceFormat === "factory") {
    rejections.push({
      path: "$",
      message: "Legacy .factory.json format is disallowed in strict mode",
      code: "legacy-format-rejected",
    });
  }

  const root = decoded.raw;
  const checks = parseChecksConfig(
    root.checks,
    rejections,
    warnings,
    legacyMode,
  );
  const reviewers = parseReviewersConfig(root.reviewers, rejections);
  const telemetry = parseTelemetryConfig(root.telemetry, rejections);
  const secrets = parseSecretsSeam(root.secrets, rejections);
  const workTracking = parseWorkTrackingSeam(root.workTracking, rejections);
  const compute = parseComputeSeam(root.compute, rejections);
  const executionBase = parseExecutionSeam(root.execution, rejections);
  const admissionBase = parseAdmissionConfig(
    root.workAdmission ?? root.admission ?? root.intake,
    rejections,
  );
  const workAdmission = parseConwipWatermarks(
    root.conwip ?? root.conveyor,
    admissionBase,
    rejections,
  );
  const investigation = parseInvestigationConfig(
    root.investigation,
    rejections,
  );
  const simplification = parseSimplifyConfig(
    root.simplification ?? root.simplify,
    rejections,
  );
  const pipeline = parsePipelineConfig(root.pipeline, rejections);
  const dependabot = parseDependabotSection(root.dependabot, rejections);
  const { policyStages, executionStages } = parseStageConfigurations(
    root.stages,
    switches,
    rejections,
  );
  const execution = {
    ...executionBase,
    stages: { ...executionBase.stages, ...executionStages },
  };
  const extensions = collectVendorExtensions(root, legacyMode, rejections);

  if (rejections.length > 0) {
    return { ok: false, rejections, warnings, sourceFormat };
  }

  return {
    ok: true,
    config: {
      schemaVersion: 1,
      policy: {
        path: decoded.options.sourcePath ?? DEFAULT_CONFIG_PATH,
      },
      secrets,
      workTracking,
      compute,
      checks,
      execution,
      stages: policyStages,
      pipeline,
      capabilities: DEFAULT_AUTOMATION_CONFIG.capabilities,
      workAdmission,
      investigation,
      implementation: DEFAULT_AUTOMATION_CONFIG.implementation,
      simplification,
      telemetry,
      dependabot,
      reviewers,
      extensions,
    },
    warnings,
    sourceFormat,
    switches,
  };
}

/** Load automation configuration and throw `ConfigValidationError` on rejections. */
export function loadConfig(
  input: LoadConfigInput | Readonly<Record<string, unknown>> | string = {},
): ResolvedAutomationConfig {
  if (isPlainObject(input) && Object.keys(input).length === 0) {
    return DEFAULT_AUTOMATION_CONFIG;
  }
  const outcome = parseAutomationConfig(input);
  if (!outcome.ok) {
    throw new ConfigValidationError(outcome.rejections);
  }
  return outcome.config;
}

/** Strict canonical loader rejecting legacy `.factory.json` tolerance rules. */
export function loadConfigStrict(
  input: LoadConfigInput | Readonly<Record<string, unknown>> | string,
): ResolvedAutomationConfig {
  const options: LoadConfigInput =
    typeof input === "string"
      ? { jsonText: input, strict: true }
      : isPlainObject(input) && "raw" in input
        ? { ...(input as LoadConfigInput), strict: true }
        : { raw: input, strict: true };
  return loadConfig(options);
}
