export type SwitchKind =
  | "kill-switch"
  | "opt-in-feature"
  | "operational-toggle";

export interface SwitchDefinition {
  readonly canonicalName: string;
  readonly kind: SwitchKind;
  readonly defaultValue: boolean;
  readonly legacyAliases: readonly string[];
  readonly invertedLegacyAliases: readonly string[];
}

export interface EffectiveSwitches {
  readonly automationLanesEnabled: boolean;
  readonly automationLanesRepoEnabled: boolean;
  readonly meteredApiKeysEnabled: boolean;
  readonly localCodexRunnerEnabled: boolean;
  readonly localGeminiRunnerEnabled: boolean;
  readonly prReviewDisabled: boolean;
  readonly securityReviewDisabled: boolean;
  readonly anthropicProviderDisabled: boolean;
  readonly openaiProviderDisabled: boolean;
  readonly googleProviderDisabled: boolean;
  readonly resolvedFrom: Readonly<
    Record<string, "canonical" | "legacy" | "inverted-legacy" | "default">
  >;
}

export const CONFIGURATION_SWITCH_DEFINITIONS: readonly SwitchDefinition[] = [
  {
    canonicalName: "AUTOMATION_LANES_ENABLED",
    kind: "kill-switch",
    defaultValue: false,
    legacyAliases: ["FACTORY_LANES_ENABLED"],
    invertedLegacyAliases: [],
  },
  {
    canonicalName: "AUTOMATION_LANES_REPO_ENABLED",
    kind: "opt-in-feature",
    defaultValue: false,
    legacyAliases: ["FACTORY_LANES_REPO_ENABLED"],
    invertedLegacyAliases: [],
  },
  {
    canonicalName: "METERED_API_KEYS_ENABLED",
    kind: "opt-in-feature",
    defaultValue: false,
    legacyAliases: [],
    invertedLegacyAliases: ["CLAUDE_API_KEYS_DISABLED"],
  },
  {
    canonicalName: "LOCAL_CODEX_RUNNER_ENABLED",
    kind: "operational-toggle",
    defaultValue: false,
    legacyAliases: [],
    invertedLegacyAliases: [],
  },
  {
    canonicalName: "LOCAL_GEMINI_RUNNER_ENABLED",
    kind: "operational-toggle",
    defaultValue: false,
    legacyAliases: [],
    invertedLegacyAliases: [],
  },
  {
    canonicalName: "PR_REVIEW_DISABLED",
    kind: "kill-switch",
    defaultValue: false,
    legacyAliases: [],
    invertedLegacyAliases: [],
  },
  {
    canonicalName: "SECURITY_REVIEW_DISABLED",
    kind: "kill-switch",
    defaultValue: false,
    legacyAliases: [],
    invertedLegacyAliases: [],
  },
  {
    canonicalName: "ANTHROPIC_PROVIDER_DISABLED",
    kind: "kill-switch",
    defaultValue: false,
    legacyAliases: [],
    invertedLegacyAliases: [],
  },
  {
    canonicalName: "OPENAI_PROVIDER_DISABLED",
    kind: "kill-switch",
    defaultValue: false,
    legacyAliases: [],
    invertedLegacyAliases: [],
  },
  {
    canonicalName: "GOOGLE_PROVIDER_DISABLED",
    kind: "kill-switch",
    defaultValue: false,
    legacyAliases: [],
    invertedLegacyAliases: [],
  },
];

export const CONFIGURATION_SWITCH_NAMES: readonly string[] =
  CONFIGURATION_SWITCH_DEFINITIONS.map((item) => item.canonicalName);

function resolveSingleSwitch(
  definition: SwitchDefinition,
  env: Readonly<Record<string, string | undefined>>,
): {
  readonly value: boolean;
  readonly source: "canonical" | "legacy" | "inverted-legacy" | "default";
} {
  const canonicalRaw = env[definition.canonicalName];
  if (canonicalRaw !== undefined && canonicalRaw.length > 0) {
    return { value: canonicalRaw === "true", source: "canonical" };
  }
  for (const alias of definition.legacyAliases) {
    const raw = env[alias];
    if (raw !== undefined && raw.length > 0) {
      return { value: raw === "true", source: "legacy" };
    }
  }
  for (const invertedAlias of definition.invertedLegacyAliases) {
    const raw = env[invertedAlias];
    if (raw !== undefined && raw.length > 0) {
      return { value: raw !== "true", source: "inverted-legacy" };
    }
  }
  return { value: definition.defaultValue, source: "default" };
}

/**
 * Resolve all canonical configuration switches with exact `"true"` matching and
 * inverted legacy alias support (`METERED_API_KEYS_ENABLED` <- `!CLAUDE_API_KEYS_DISABLED`).
 */
export function resolveEffectiveSwitches(
  env: Readonly<Record<string, string | undefined>> = {},
): EffectiveSwitches {
  const values = new Map<string, boolean>();
  const resolvedFrom: Record<
    string,
    "canonical" | "legacy" | "inverted-legacy" | "default"
  > = {};
  for (const def of CONFIGURATION_SWITCH_DEFINITIONS) {
    const outcome = resolveSingleSwitch(def, env);
    values.set(def.canonicalName, outcome.value);
    resolvedFrom[def.canonicalName] = outcome.source;
  }
  return {
    automationLanesEnabled: values.get("AUTOMATION_LANES_ENABLED") ?? false,
    automationLanesRepoEnabled:
      values.get("AUTOMATION_LANES_REPO_ENABLED") ?? false,
    meteredApiKeysEnabled: values.get("METERED_API_KEYS_ENABLED") ?? false,
    localCodexRunnerEnabled: values.get("LOCAL_CODEX_RUNNER_ENABLED") ?? false,
    localGeminiRunnerEnabled:
      values.get("LOCAL_GEMINI_RUNNER_ENABLED") ?? false,
    prReviewDisabled: values.get("PR_REVIEW_DISABLED") ?? false,
    securityReviewDisabled: values.get("SECURITY_REVIEW_DISABLED") ?? false,
    anthropicProviderDisabled:
      values.get("ANTHROPIC_PROVIDER_DISABLED") ?? false,
    openaiProviderDisabled: values.get("OPENAI_PROVIDER_DISABLED") ?? false,
    googleProviderDisabled: values.get("GOOGLE_PROVIDER_DISABLED") ?? false,
    resolvedFrom,
  };
}
