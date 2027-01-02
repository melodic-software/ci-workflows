import { parseAdmissionConfig } from "./admission-parsers.ts";
import { parseCapabilitiesConfig } from "./capability-parsers.ts";
import { parseConventionsConfig } from "./conventions-parser.ts";
import { DEFAULT_AUTOMATION_CONFIG, DEFAULT_CONFIG_PATH } from "./defaults.ts";
import { parseExecutionSeam } from "./execution-seam-parser.ts";
import { invalidJsonMessage } from "./json-syntax.ts";
import {
  parseChecksConfig,
  parsePipelineConfig,
  parseReviewersConfig,
  parseTelemetryConfig,
} from "./pipeline-parsers.ts";
import { parseReviewPolicy } from "./review-policy.ts";
import {
  parseComputeSeam,
  parseDependabotSection,
  parseSecretsSeam,
  parseWorkTrackingSeam,
} from "./seam-parsers.ts";
import { parseSetupConfig } from "./setup-parser.ts";
import { parseSimplifyConfig } from "./simplify-parsers.ts";
import { parseStageConfigurations } from "./stage-parsers.ts";
import { type EffectiveSwitches, resolveEffectiveSwitches } from "./switches.ts";
import type { ConfigWarning, Rejection, ResolvedAutomationConfig } from "./types.ts";
import {
  ConfigValidationError,
  isAddress,
  isPlainObject,
  rejectFound,
  requireSchemaVersion,
  unknownKeyMessage,
  validateRawRootObject,
} from "./validators.ts";
import {
  parseDiscoveryConfig,
  parseEvidenceConfig,
  parseGardeningConfig,
  parseImplementationConfig,
  parseInvestigationConfig,
  parsePreviewsConfig,
} from "./work-parsers.ts";

const KNOWN_TOP_LEVEL_KEYS = new Set([
  "$schema",
  "schemaVersion",
  "secrets",
  "workTracking",
  "compute",
  "setup",
  "checks",
  "execution",
  "stages",
  "pipeline",
  "capabilities",
  "workAdmission",
  "investigation",
  "discovery",
  "gardening",
  "evidence",
  "previews",
  "implementation",
  "simplification",
  "telemetry",
  "dependabot",
  "reviewers",
  "reviewPolicy",
  "policyCascade",
  "conventions",
]);

const POLICY_CASCADE_REMOVAL = "2027-04-01";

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
        message: unknownKeyMessage(
          "top-level key",
          key,
          'a key that starts with "x-" sets nothing',
        ),
        code: "unknown-top-level-key",
      });
    }
  }
  return extensions;
}

function checkSchemaAddress(value: unknown, rejections: Rejection[]): void {
  if (value === undefined || isAddress(value)) return;
  rejectFound(
    value,
    "$schema",
    {
      expected: "the address of the schema",
      fix: "copy the $schema line of automation.json in melodic-software/ci-workflows",
      notAFix: "a path in this repository",
      code: "invalid-url",
    },
    rejections,
  );
}

function decodeRawInput(
  input: LoadConfigInput | Readonly<Record<string, unknown>> | string,
  rejections: Rejection[],
): { readonly raw: unknown; readonly options: LoadConfigInput } {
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
    } catch {
      rejections.push({
        path: "$",
        message: invalidJsonMessage(opts.jsonText),
        code: "invalid-json",
      });
      return { raw: undefined, options: opts };
    }
  }
  const raw = opts.raw === undefined ? { schemaVersion: 1 } : opts.raw;
  return { raw, options: opts };
}

export function parseAutomationConfig(
  input: LoadConfigInput | Readonly<Record<string, unknown>> | string = { raw: undefined },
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
  if (root.policyCascade !== undefined) {
    warnings.push({
      path: "policyCascade",
      code: "deprecated-policy-cascade",
      message: `"policyCascade" has no effect and is removed on ${POLICY_CASCADE_REMOVAL}. Fix: delete the section.`,
    });
  }
  checkSchemaAddress(root.$schema, rejections);
  requireSchemaVersion(root.schemaVersion, rejections);
  const checks = parseChecksConfig(root.checks, rejections);
  const reviewers = parseReviewersConfig(root.reviewers, rejections);
  const reviewPolicy = parseReviewPolicy(root.reviewPolicy, rejections);
  const telemetry = parseTelemetryConfig(root.telemetry, rejections);
  const secrets = parseSecretsSeam(root.secrets, rejections);
  const workTracking = parseWorkTrackingSeam(root.workTracking, rejections);
  const compute = parseComputeSeam(root.compute, rejections);
  const setup = parseSetupConfig(root.setup, rejections);
  const executionBase = parseExecutionSeam(root.execution, rejections, warnings);
  const workAdmission = parseAdmissionConfig(root.workAdmission, rejections);
  const investigation = parseInvestigationConfig(root.investigation, rejections);
  const discovery = parseDiscoveryConfig(root.discovery, rejections);
  const gardening = parseGardeningConfig(root.gardening, rejections);
  const evidence = parseEvidenceConfig(root.evidence, rejections);
  const previews = parsePreviewsConfig(root.previews, rejections);
  const implementation = parseImplementationConfig(root.implementation, rejections);
  const simplification = parseSimplifyConfig(root.simplification, rejections);
  const pipeline = parsePipelineConfig(root.pipeline, rejections);
  const dependabot = parseDependabotSection(root.dependabot, rejections);
  const conventions = parseConventionsConfig(root.conventions, rejections);
  const capabilities = parseCapabilitiesConfig(root.capabilities, rejections);
  const { policyStages, executionStages } = parseStageConfigurations(
    root.stages,
    rejections,
    executionBase.stages,
    warnings,
  );
  const execution = { ...executionBase, stages: executionStages };
  const extensions = collectVendorExtensions(root, rejections);

  if (rejections.length > 0) {
    return { ok: false, rejections, warnings, sourceFormat };
  }

  return {
    ok: true,
    config: {
      schemaVersion: 1,
      policy: { path: decoded.options.sourcePath ?? DEFAULT_CONFIG_PATH },
      secrets,
      workTracking,
      compute,
      setup,
      checks,
      execution,
      stages: policyStages,
      pipeline,
      capabilities,
      workAdmission,
      investigation,
      discovery,
      ...(gardening === undefined ? {} : { gardening }),
      implementation,
      evidence,
      previews,
      simplification,
      telemetry,
      dependabot,
      reviewers,
      reviewPolicy,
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
