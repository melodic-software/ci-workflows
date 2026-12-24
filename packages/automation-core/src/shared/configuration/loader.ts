import { parseAdmissionConfig } from "./admission-parsers.ts";
import { parseCapabilitiesConfig } from "./capability-parsers.ts";
import { parseConventionsConfig } from "./conventions-parser.ts";
import { DEFAULT_AUTOMATION_CONFIG, DEFAULT_CONFIG_PATH } from "./defaults.ts";
import { parseExecutionSeam } from "./execution-seam-parser.ts";
import {
  parseChecksConfig,
  parsePipelineConfig,
  parseReviewersConfig,
  parseTelemetryConfig,
} from "./pipeline-parsers.ts";
import { parsePolicyCascadeConfig } from "./policy-cascade-parsers.ts";
import {
  parseComputeSeam,
  parseDependabotSection,
  parseSecretsSeam,
  parseWorkTrackingSeam,
} from "./seam-parsers.ts";
import { parseSimplifyConfig } from "./simplify-parsers.ts";
import { parseStageConfigurations } from "./stage-parsers.ts";
import { type EffectiveSwitches, resolveEffectiveSwitches } from "./switches.ts";
import type { ConfigWarning, Rejection, ResolvedAutomationConfig } from "./types.ts";
import {
  ConfigValidationError,
  isPlainObject,
  readObject,
  readOptionalString,
  rejectUnknownKeys,
  requireSchemaVersion,
  validateRawRootObject,
} from "./validators.ts";
import { parseImplementationConfig, parseInvestigationConfig } from "./work-parsers.ts";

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
  "policyCascade",
  "conventions",
]);

const POLICY_KEYS: ReadonlySet<string> = new Set([
  "path",
] satisfies (keyof ResolvedAutomationConfig["policy"])[]);

export type ConfigSourceFormat = "automation";

export interface LoadConfigInput {
  readonly raw?: unknown;
  readonly jsonText?: string;
  readonly sourcePath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

const LOAD_CONFIG_INPUT_KEYS: readonly string[] = [
  "raw",
  "jsonText",
  "sourcePath",
  "env",
] satisfies (keyof LoadConfigInput)[];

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

function collectVendorExtensions(
  rawObj: Readonly<Record<string, unknown>>,
  rejections: Rejection[],
): Readonly<Record<string, unknown>> {
  const extensions: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawObj)) {
    if (key.startsWith("x-")) {
      extensions[key] = value;
      continue;
    }
    if (!KNOWN_TOP_LEVEL_KEYS.has(key)) {
      rejections.push({
        path: key,
        message: `Unknown top-level key "${key}" (prefix vendor extensions with "x-")`,
        code: "unknown-top-level-key",
      });
    }
  }
  return extensions;
}

function checkSchemaAddress(value: unknown, rejections: Rejection[]): void {
  if (value === undefined || (typeof value === "string" && URL.canParse(value))) return;
  rejections.push({
    path: "$schema",
    message:
      "Expected the address of the schema. Fix: copy the $schema line of automation.json in melodic-software/ci-workflows. Not a fix: a path in this repository",
    code: "invalid-url",
  });
}

function checkPolicySection(raw: unknown, rejections: Rejection[]): void {
  if (raw === undefined) return;
  const policy = readObject(raw, "policy", "policy", rejections);
  if (policy === undefined) return;
  rejectUnknownKeys(policy, POLICY_KEYS, "policy", rejections, "policy property");
  readOptionalString(policy, "path", "policy", rejections);
}

function decodeRawInput(
  input: LoadConfigInput | Readonly<Record<string, unknown>> | string,
  rejections: Rejection[],
): {
  readonly raw: unknown;
  readonly options: LoadConfigInput;
} {
  if (typeof input === "string") {
    return decodeRawInput({ jsonText: input }, rejections);
  }
  if (isPlainObject(input) && !LOAD_CONFIG_INPUT_KEYS.some((key) => key in input)) {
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
  const raw = opts.raw === undefined ? { schemaVersion: 1 } : opts.raw;
  return { raw, options: opts };
}

export function parseAutomationConfig(
  input: LoadConfigInput | Readonly<Record<string, unknown>> | string = {
    raw: undefined,
  },
): ConfigLoadResult {
  const rejections: Rejection[] = [];
  const warnings: ConfigWarning[] = [];
  const sourceFormat: ConfigSourceFormat = "automation";
  const decoded = decodeRawInput(input, rejections);
  if (rejections.length > 0) {
    return { ok: false, rejections, warnings, sourceFormat };
  }
  const switches = resolveEffectiveSwitches(decoded.options.env ?? {});

  if (!validateRawRootObject(decoded.raw, rejections)) {
    return { ok: false, rejections, warnings, sourceFormat };
  }

  const root = decoded.raw;
  checkSchemaAddress(root.$schema, rejections);
  requireSchemaVersion(root.schemaVersion, rejections);
  checkPolicySection(root.policy, rejections);
  const checks = parseChecksConfig(root.checks, rejections);
  const reviewers = parseReviewersConfig(root.reviewers, rejections);
  const telemetry = parseTelemetryConfig(root.telemetry, rejections);
  const secrets = parseSecretsSeam(root.secrets, rejections);
  const workTracking = parseWorkTrackingSeam(root.workTracking, rejections);
  const compute = parseComputeSeam(root.compute, rejections);
  const executionBase = parseExecutionSeam(root.execution, rejections);
  const workAdmission = parseAdmissionConfig(root.workAdmission, rejections);
  const investigation = parseInvestigationConfig(root.investigation, rejections);
  const implementation = parseImplementationConfig(root.implementation, rejections);
  const simplification = parseSimplifyConfig(root.simplification, rejections);
  const pipeline = parsePipelineConfig(root.pipeline, rejections);
  const dependabot = parseDependabotSection(root.dependabot, rejections);
  const policyCascade = parsePolicyCascadeConfig(root.policyCascade, rejections);
  const conventions = parseConventionsConfig(root.conventions, rejections);
  const capabilities = parseCapabilitiesConfig(root.capabilities, rejections);
  const { policyStages, executionStages } = parseStageConfigurations(
    root.stages,
    rejections,
    executionBase.stages,
  );
  const execution = {
    ...executionBase,
    stages: executionStages,
  };
  const extensions = collectVendorExtensions(root, rejections);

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
      capabilities,
      workAdmission,
      investigation,
      implementation,
      simplification,
      telemetry,
      dependabot,
      reviewers,
      policyCascade,
      ...(conventions === undefined ? {} : { conventions }),
      extensions,
    },
    warnings,
    sourceFormat,
    switches,
  };
}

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

export function loadConfigStrict(
  input: LoadConfigInput | Readonly<Record<string, unknown>> | string,
): ResolvedAutomationConfig {
  if (typeof input === "string") return loadConfig(input);
  const keys = isPlainObject(input) ? Object.keys(input) : [];
  const isLoadInput =
    keys.includes("raw") ||
    (keys.length > 0 && keys.every((key) => LOAD_CONFIG_INPUT_KEYS.includes(key)));
  return loadConfig(isLoadInput ? input : { raw: input });
}
