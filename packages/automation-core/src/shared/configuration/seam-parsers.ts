import { DEFAULT_AUTOMATION_CONFIG } from "./defaults.ts";
import type {
  AuthMode,
  Rejection,
  ResolvedAutomationConfig,
  SecretProvider,
} from "./types.ts";
import {
  isPlainObject,
  readOptionalBoolean,
  readOptionalString,
  readOptionalStringArray,
} from "./validators.ts";

const SECRET_PROVIDERS = new Set<SecretProvider>([
  "oidc-token-broker",
  "vault-exec",
  "custom-command",
  "env",
]);

const WORK_TRACKING_PROVIDERS = new Set<
  "github-issues" | "linear" | "jira" | "azure-devops" | "custom"
>(["github-issues", "linear", "jira", "azure-devops", "custom"]);

const AUTH_MODES = new Set<AuthMode>([
  "oauth-secret",
  "local-session",
  "metered-api-key",
  "self-hosted-none",
]);

function readStringMap(
  raw: unknown,
  fallback: Readonly<Record<string, string>>,
  path: string,
  rejections: Rejection[],
): Readonly<Record<string, string>> {
  if (raw === undefined) {
    return fallback;
  }
  if (!isPlainObject(raw)) {
    rejections.push({
      path,
      message: "Expected string map",
      code: "invalid-object",
    });
    return fallback;
  }
  const map: Record<string, string> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (typeof val === "string") {
      map[key] = val;
    } else {
      rejections.push({
        path: `${path}.${key}`,
        message: "Expected string",
        code: "invalid-string",
      });
    }
  }
  return map;
}

/** Parse the `secrets` architectural seam section. */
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
  const providerRaw = readOptionalString(
    raw,
    "provider",
    "secrets",
    rejections,
  );
  let provider = defaults.provider;
  if (providerRaw !== undefined) {
    if (SECRET_PROVIDERS.has(providerRaw as SecretProvider)) {
      provider = providerRaw as SecretProvider;
    } else {
      rejections.push({
        path: "secrets.provider",
        message: "Unknown secrets provider",
        code: "invalid-enum",
      });
    }
  }
  const credentialModesRaw = isPlainObject(raw.credentialModes)
    ? raw.credentialModes
    : undefined;
  const credentialModes: Record<string, AuthMode> = {
    ...defaults.credentialModes,
  };
  if (credentialModesRaw !== undefined) {
    for (const [key, value] of Object.entries(credentialModesRaw)) {
      if (typeof value === "string" && AUTH_MODES.has(value as AuthMode)) {
        credentialModes[key] = value as AuthMode;
      } else {
        rejections.push({
          path: `secrets.credentialModes.${key}`,
          message: "Invalid AuthMode",
          code: "invalid-enum",
        });
      }
    }
  }
  const command = readOptionalStringArray(
    raw,
    "command",
    "secrets",
    rejections,
  );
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

/** Parse the `workTracking` architectural seam section. */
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
  const providerRaw = readOptionalString(
    raw,
    "provider",
    "workTracking",
    rejections,
  );
  let provider = defaults.provider;
  if (providerRaw !== undefined) {
    if (
      WORK_TRACKING_PROVIDERS.has(
        providerRaw as ResolvedAutomationConfig["workTracking"]["provider"],
      )
    ) {
      provider =
        providerRaw as ResolvedAutomationConfig["workTracking"]["provider"];
    } else {
      rejections.push({
        path: "workTracking.provider",
        message: "Unknown workTracking provider",
        code: "invalid-enum",
      });
    }
  }
  const statusField =
    readOptionalString(raw, "statusField", "workTracking", rejections) ??
    defaults.statusField;
  const project = readOptionalString(
    raw,
    "project",
    "workTracking",
    rejections,
  );
  return {
    provider,
    statusField,
    ...(project === undefined ? {} : { project }),
  };
}

/** Parse the `compute` architectural seam section. */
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
  return {
    agentRunner:
      readOptionalString(raw, "agentRunner", "compute", rejections) ??
      defaults.agentRunner,
    controlRunner:
      readOptionalString(raw, "controlRunner", "compute", rejections) ??
      defaults.controlRunner,
    tokenBrokerRunner:
      readOptionalString(raw, "tokenBrokerRunner", "compute", rejections) ??
      defaults.tokenBrokerRunner,
    harnessRunners: readStringMap(
      raw.harnessRunners,
      defaults.harnessRunners,
      "compute.harnessRunners",
      rejections,
    ),
  };
}

/** Parse the `dependabot` policy section cleanly. */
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
  return {
    autoTierEnabled:
      readOptionalBoolean(raw, "autoTierEnabled", "dependabot", rejections) ??
      defaults.autoTierEnabled,
    reviewOnlyDependencies:
      readOptionalStringArray(
        raw,
        "reviewOnlyDependencies",
        "dependabot",
        rejections,
      ) ?? defaults.reviewOnlyDependencies,
    protectedPathPrefixes:
      readOptionalStringArray(
        raw,
        "protectedPathPrefixes",
        "dependabot",
        rejections,
      ) ?? defaults.protectedPathPrefixes,
  };
}
