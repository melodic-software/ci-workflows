import { DEFAULT_AUTOMATION_CONFIG } from "./defaults.ts";
import type { AuthMode, Rejection, ResolvedAutomationConfig, SecretProvider } from "./types.ts";
import {
  COMMAND_RULES,
  DEFAULT_THEN_APPLIES,
  describeFound,
  ENTRY_IN_USE,
  isPlainObject,
  NON_EMPTY_TEXT,
  readEnumValue,
  readOptionalBoolean,
  readOptionalEnumValue,
  readOptionalString,
  readOptionalStringArray,
  readRequiredText,
  readShapedText,
  rejectUnknownKeys,
  type TextShape,
} from "./validators.ts";

const SECRETS_KEYS: ReadonlySet<string> = new Set([
  "provider",
  "credentialModes",
  "command",
  "envMapping",
] satisfies (keyof ResolvedAutomationConfig["secrets"])[]);

const WORK_TRACKING_KEYS: ReadonlySet<string> = new Set([
  "provider",
  "statusField",
  "project",
] satisfies (keyof ResolvedAutomationConfig["workTracking"])[]);

const COMPUTE_KEYS: ReadonlySet<string> = new Set([
  "agentRunner",
  "controlRunner",
  "tokenBrokerRunner",
  "harnessRunners",
] satisfies (keyof ResolvedAutomationConfig["compute"])[]);

const DEPENDABOT_KEYS: ReadonlySet<string> = new Set([
  "autoTierEnabled",
  "reviewOnlyDependencies",
  "protectedPathPrefixes",
] satisfies (keyof ResolvedAutomationConfig["dependabot"])[]);

const RUNNER_LABEL = {
  pattern: /^[a-z0-9][a-z0-9._-]{0,63}$/u,
  description:
    'a runner label of at most 64 lower-case letters, digits, ".", "_" and "-" that starts with a letter or digit',
};

const SECRET_PROVIDERS: readonly SecretProvider[] = [
  "oidc-token-broker",
  "vault-exec",
  "custom-command",
  "env",
];

const WORK_TRACKING_PROVIDERS: readonly ResolvedAutomationConfig["workTracking"]["provider"][] = [
  "github-issues",
  "linear",
  "jira",
  "azure-devops",
  "custom",
];

const AUTH_MODES: readonly AuthMode[] = [
  "oauth-secret",
  "local-session",
  "metered-api-key",
  "self-hosted-none",
];

const AUTH_MODE_SPEC = {
  allowed: AUTH_MODES,
  label: "credential mode",
  notAFix: ENTRY_IN_USE,
};

export function readStringMap(
  raw: unknown,
  fallback: Readonly<Record<string, string>>,
  path: string,
  rejections: Rejection[],
  shape: TextShape = NON_EMPTY_TEXT,
): Readonly<Record<string, string>> {
  if (raw === undefined) {
    return fallback;
  }
  if (!isPlainObject(raw)) {
    rejections.push({
      path,
      message: `Expected names with their texts, found ${describeFound(raw)}. Fix: write it as {"name": "text"}. Not a fix: ${DEFAULT_THEN_APPLIES}`,
      code: "invalid-object",
    });
    return fallback;
  }
  const map: Record<string, string> = {};
  for (const [key, val] of Object.entries(raw)) {
    const text = readRequiredText(val, `${path}.${key}`, shape, ENTRY_IN_USE, rejections);
    if (text !== undefined) map[key] = text;
  }
  return map;
}

export function parseSecretsSeam(
  raw: unknown,
  rejections: Rejection[],
): ResolvedAutomationConfig["secrets"] {
  const defaults = DEFAULT_AUTOMATION_CONFIG.secrets;
  if (raw === undefined) {
    return defaults;
  }
  if (!isPlainObject(raw)) {
    rejections.push({
      path: "secrets",
      message: "Expected secrets seam to be an object",
      code: "invalid-object",
    });
    return defaults;
  }
  rejectUnknownKeys(raw, SECRETS_KEYS, "secrets", rejections, "secrets property");
  const provider =
    readOptionalEnumValue(
      raw.provider,
      "secrets.provider",
      { allowed: SECRET_PROVIDERS, label: "secrets provider", notAFix: DEFAULT_THEN_APPLIES },
      rejections,
    ) ?? defaults.provider;
  const credentialModes: Record<string, AuthMode> = {
    ...defaults.credentialModes,
  };
  if (isPlainObject(raw.credentialModes)) {
    for (const [key, value] of Object.entries(raw.credentialModes)) {
      const mode = readEnumValue(
        value,
        `secrets.credentialModes.${key}`,
        AUTH_MODE_SPEC,
        rejections,
      );
      if (mode !== undefined) credentialModes[key] = mode;
    }
  } else if (raw.credentialModes !== undefined) {
    rejections.push({
      path: "secrets.credentialModes",
      message: "Expected credentialModes to be an object",
      code: "invalid-object",
    });
  }
  const command = readOptionalStringArray(raw, "command", "secrets", rejections, COMMAND_RULES);
  const envMapping = readStringMap(
    raw.envMapping,
    defaults.envMapping,
    "secrets.envMapping",
    rejections,
  );
  return {
    provider,
    credentialModes,
    ...(command === undefined ? {} : { command }),
    envMapping,
  };
}

export function parseWorkTrackingSeam(
  raw: unknown,
  rejections: Rejection[],
): ResolvedAutomationConfig["workTracking"] {
  const defaults = DEFAULT_AUTOMATION_CONFIG.workTracking;
  if (raw === undefined) {
    return defaults;
  }
  if (!isPlainObject(raw)) {
    rejections.push({
      path: "workTracking",
      message: "Expected workTracking seam to be an object",
      code: "invalid-object",
    });
    return defaults;
  }
  rejectUnknownKeys(raw, WORK_TRACKING_KEYS, "workTracking", rejections, "workTracking property");
  const provider =
    readOptionalEnumValue(
      raw.provider,
      "workTracking.provider",
      {
        allowed: WORK_TRACKING_PROVIDERS,
        label: "work tracking provider",
        notAFix: DEFAULT_THEN_APPLIES,
      },
      rejections,
    ) ?? defaults.provider;
  const statusField =
    readOptionalString(raw, "statusField", "workTracking", rejections) ?? defaults.statusField;
  const project = readOptionalString(raw, "project", "workTracking", rejections);
  return {
    provider,
    statusField,
    ...(project === undefined ? {} : { project }),
  };
}

export function parseComputeSeam(
  raw: unknown,
  rejections: Rejection[],
): ResolvedAutomationConfig["compute"] {
  const defaults = DEFAULT_AUTOMATION_CONFIG.compute;
  if (raw === undefined) {
    return defaults;
  }
  if (!isPlainObject(raw)) {
    rejections.push({
      path: "compute",
      message: "Expected compute seam to be an object",
      code: "invalid-object",
    });
    return defaults;
  }
  rejectUnknownKeys(raw, COMPUTE_KEYS, "compute", rejections, "compute property");
  const readRunner = (key: "agentRunner" | "controlRunner" | "tokenBrokerRunner") =>
    readShapedText(raw[key], `compute.${key}`, RUNNER_LABEL, rejections) ?? defaults[key];
  return {
    agentRunner: readRunner("agentRunner"),
    controlRunner: readRunner("controlRunner"),
    tokenBrokerRunner: readRunner("tokenBrokerRunner"),
    harnessRunners: readStringMap(
      raw.harnessRunners,
      defaults.harnessRunners,
      "compute.harnessRunners",
      rejections,
      RUNNER_LABEL,
    ),
  };
}

export function parseDependabotSection(
  raw: unknown,
  rejections: Rejection[],
): ResolvedAutomationConfig["dependabot"] {
  const defaults = DEFAULT_AUTOMATION_CONFIG.dependabot;
  if (raw === undefined) {
    return defaults;
  }
  if (!isPlainObject(raw)) {
    rejections.push({
      path: "dependabot",
      message: "Expected dependabot to be an object",
      code: "invalid-object",
    });
    return defaults;
  }
  rejectUnknownKeys(raw, DEPENDABOT_KEYS, "dependabot", rejections, "dependabot property");
  return {
    autoTierEnabled:
      readOptionalBoolean(raw, "autoTierEnabled", "dependabot", rejections) ??
      defaults.autoTierEnabled,
    reviewOnlyDependencies:
      readOptionalStringArray(raw, "reviewOnlyDependencies", "dependabot", rejections) ??
      defaults.reviewOnlyDependencies,
    protectedPathPrefixes:
      readOptionalStringArray(raw, "protectedPathPrefixes", "dependabot", rejections) ??
      defaults.protectedPathPrefixes,
  };
}
