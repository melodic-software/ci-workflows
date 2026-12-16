/**
 * Pure `automation.json` strict loader and validator matching `schemas/v1/automation.schema.json`.
 * Zero Node builtins, zero I/O.
 */

import {
  DEFAULT_AUTOMATION_CONFIG,
  DEFAULT_STAGE_ROUTING,
} from "./automation-config-defaults.ts";
import {
  parseChecksSection,
  parseComputeSeam,
  parseSecretsSeam,
  parseTelemetrySeam,
  parseWorkTrackingSeam,
} from "./automation-config-seams.ts";
import { parseSimpleSections } from "./automation-config-sections.ts";
import { parseExecutionAndStages } from "./automation-config-stages.ts";
import {
  ConfigValidationError,
  DEFAULT_CONFIG_PATH,
  isPlainObject,
  type Rejection,
  type ResolvedAutomationConfig,
} from "./automation-config-types.ts";

export type {
  CapabilityGrantPolicy,
  PipelineExecutionMode,
  RatchetMode,
  Rejection,
  ResolvedAutomationConfig,
  StageExecutionConfig,
  StageMode,
  StagePolicyEntry,
  StageProfileConfig,
} from "./automation-config-types.ts";
export {
  ConfigValidationError,
  DEFAULT_AUTOMATION_CONFIG,
  DEFAULT_CONFIG_PATH,
  DEFAULT_STAGE_ROUTING,
};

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

export interface LoadConfigInput {
  readonly raw?: unknown;
  readonly jsonText?: string | undefined;
  readonly sourcePath?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly strict?: boolean | undefined;
}

export type ConfigLoadResult =
  | { readonly ok: true; readonly config: ResolvedAutomationConfig }
  | { readonly ok: false; readonly rejections: readonly Rejection[] };

function decodeRawInput(
  input: LoadConfigInput | Readonly<Record<string, unknown>> | string,
  rejections: Rejection[],
): { readonly raw: unknown; readonly options: LoadConfigInput } {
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

/** Parse and validate `automation.json` purely without side effects or I/O. */
export function parseAutomationConfig(
  input: LoadConfigInput | Readonly<Record<string, unknown>> | string = {},
): ConfigLoadResult {
  const rejections: Rejection[] = [];
  const decoded = decodeRawInput(input, rejections);
  if (rejections.length > 0) return { ok: false, rejections };

  if (!isPlainObject(decoded.raw)) {
    rejections.push({
      path: "$",
      message: "Configuration root must be a JSON object",
      code: "invalid-root",
    });
    return { ok: false, rejections };
  }

  const root = decoded.raw;
  if (root.schemaVersion !== undefined && root.schemaVersion !== 1) {
    rejections.push({
      path: "schemaVersion",
      message: "Expected schemaVersion to equal 1",
      code: "invalid-schema-version",
    });
  } else if (decoded.options.strict && root.schemaVersion !== 1) {
    rejections.push({
      path: "schemaVersion",
      message: "Strict mode requires schemaVersion: 1",
      code: "missing-required-field",
    });
  }

  const extensions: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(root)) {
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

  const secrets = parseSecretsSeam(root.secrets, rejections);
  const workTracking = parseWorkTrackingSeam(root.workTracking, rejections);
  const compute = parseComputeSeam(root.compute, rejections);
  const checks = parseChecksSection(root.checks, rejections);
  const telemetry = parseTelemetrySeam(root.telemetry, rejections);
  const { execution, stages } = parseExecutionAndStages(
    root.execution,
    root.stages,
    rejections,
  );
  const { workAdmission, pipeline, reviewers, capabilities } =
    parseSimpleSections(root, rejections);

  if (rejections.length > 0) {
    return { ok: false, rejections };
  }

  return {
    ok: true,
    config: {
      ...DEFAULT_AUTOMATION_CONFIG,
      policy: { path: decoded.options.sourcePath ?? DEFAULT_CONFIG_PATH },
      secrets,
      workTracking,
      compute,
      checks,
      telemetry,
      execution,
      stages,
      pipeline,
      capabilities,
      workAdmission,
      reviewers,
      extensions,
    },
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

/** Canonical strict configuration loader requiring `schemaVersion: 1`. */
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
