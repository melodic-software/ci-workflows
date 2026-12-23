import { DEFAULT_AUTOMATION_CONFIG } from "./defaults.ts";
import type {
  AuthMode,
  CapabilityActivityPolicy,
  CapabilityGrantPolicy,
  Rejection,
  ResolvedAutomationConfig,
  SecretProvider,
} from "./types.ts";
import {
  isPlainObject,
  readOptionalBoolean,
  readOptionalEnum,
  readOptionalString,
  readOptionalStringArray,
  rejectUnknownKeys,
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

export function readStringMap(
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
  const provider =
    readOptionalEnum(
      raw,
      "provider",
      "secrets",
      { allowed: SECRET_PROVIDERS, message: "Unknown secrets provider" },
      rejections,
    ) ?? defaults.provider;
  const credentialModes: Record<string, AuthMode> = {
    ...defaults.credentialModes,
  };
  if (isPlainObject(raw.credentialModes)) {
    for (const [key, value] of Object.entries(raw.credentialModes)) {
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
  } else if (raw.credentialModes !== undefined) {
    rejections.push({
      path: "secrets.credentialModes",
      message: "Expected credentialModes to be an object",
      code: "invalid-object",
    });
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
  const provider =
    readOptionalEnum(
      raw,
      "provider",
      "workTracking",
      {
        allowed: WORK_TRACKING_PROVIDERS,
        message: "Unknown workTracking provider",
      },
      rejections,
    ) ?? defaults.provider;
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

const CAPABILITY_KEYS: ReadonlySet<string> = new Set([
  "enabled",
  "allowedEffects",
  "activities",
] satisfies (keyof CapabilityGrantPolicy)[]);

const CAPABILITY_ACTIVITY_KEYS: ReadonlySet<string> = new Set([
  "enabled",
  "effect",
] satisfies (keyof CapabilityActivityPolicy)[]);

function rejectUnknownActivityKeys(
  activities: unknown,
  path: string,
  rejections: Rejection[],
): void {
  if (!isPlainObject(activities)) {
    return;
  }
  for (const [name, activity] of Object.entries(activities)) {
    if (isPlainObject(activity)) {
      rejectUnknownKeys(
        activity,
        CAPABILITY_ACTIVITY_KEYS,
        `${path}.${name}`,
        rejections,
        "activity property",
      );
    }
  }
}

/** Parse the per-capability `enabled` switches of the `capabilities` section. */
export function parseCapabilitySwitches(
  raw: unknown,
  rejections: Rejection[],
): ResolvedAutomationConfig["capabilities"] {
  if (raw === undefined) {
    return DEFAULT_AUTOMATION_CONFIG.capabilities;
  }
  if (!isPlainObject(raw)) {
    rejections.push({
      path: "capabilities",
      message: "Expected capabilities to be an object",
      code: "invalid-object",
    });
    return DEFAULT_AUTOMATION_CONFIG.capabilities;
  }
  const switches: [string, { readonly enabled: boolean }][] = [];
  for (const [id, entry] of Object.entries(raw)) {
    const path = `capabilities.${id}`;
    if (!isPlainObject(entry)) {
      rejections.push({
        path,
        message: "Expected capability to be an object",
        code: "invalid-object",
      });
      continue;
    }
    rejectUnknownKeys(
      entry,
      CAPABILITY_KEYS,
      path,
      rejections,
      "capability property",
    );
    rejectUnknownActivityKeys(
      entry.activities,
      `${path}.activities`,
      rejections,
    );
    const enabled = readOptionalBoolean(entry, "enabled", path, rejections);
    if (enabled !== undefined) {
      switches.push([id, { enabled }]);
    }
  }
  return Object.fromEntries(switches);
}
