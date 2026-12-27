import {
  CONFIGURATION_SWITCHES,
  type ConfigurationSwitchDefinition,
  type SwitchKind,
} from "#shared/kernel/index.ts";

export { CONFIGURATION_SWITCHES, type ConfigurationSwitchDefinition, type SwitchKind };

export interface EffectiveSwitches {
  readonly automationLanesEnabled: boolean;
  readonly automationLanesRepoEnabled: boolean;
  readonly dependabotReviewEnabled: boolean;
  readonly queueReuseEnabled: boolean;
  readonly meteredApiKeysEnabled: boolean;
  readonly prReviewDisabled: boolean;
  readonly securityReviewDisabled: boolean;
  readonly anthropicProviderDisabled: boolean;
  readonly openaiProviderDisabled: boolean;
  readonly googleProviderDisabled: boolean;
  readonly resolvedFrom: Readonly<Record<string, "canonical" | "default">>;
}

export const CONFIGURATION_SWITCH_NAMES: readonly string[] = Object.freeze(
  CONFIGURATION_SWITCHES.map((item) => item.name),
);

function resolveSingleSwitch(
  definition: ConfigurationSwitchDefinition,
  env: Readonly<Record<string, string | undefined>>,
): {
  readonly value: boolean;
  readonly source: "canonical" | "default";
} {
  const canonicalRaw = env[definition.name];
  if (canonicalRaw !== undefined && canonicalRaw.length > 0) {
    return {
      value: canonicalRaw === definition.activationValue,
      source: "canonical",
    };
  }
  return { value: false, source: "default" };
}

export function resolveEffectiveSwitches(
  env: Readonly<Record<string, string | undefined>> = {},
): EffectiveSwitches {
  const values = new Map<string, boolean>();
  const resolvedFrom: Record<string, "canonical" | "default"> = {};
  for (const def of CONFIGURATION_SWITCHES) {
    const outcome = resolveSingleSwitch(def, env);
    values.set(def.name, outcome.value);
    resolvedFrom[def.name] = outcome.source;
  }
  return {
    automationLanesEnabled: values.get("AUTOMATION_LANES_ENABLED") ?? false,
    automationLanesRepoEnabled: values.get("AUTOMATION_LANES_REPO_ENABLED") ?? false,
    dependabotReviewEnabled: values.get("DEPENDABOT_REVIEW_ENABLED") ?? false,
    queueReuseEnabled: values.get("QUEUE_REUSE_ENABLED") ?? false,
    meteredApiKeysEnabled: values.get("METERED_API_KEYS_ENABLED") ?? false,
    prReviewDisabled: values.get("PR_REVIEW_DISABLED") ?? false,
    securityReviewDisabled: values.get("SECURITY_REVIEW_DISABLED") ?? false,
    anthropicProviderDisabled: values.get("ANTHROPIC_PROVIDER_DISABLED") ?? false,
    openaiProviderDisabled: values.get("OPENAI_PROVIDER_DISABLED") ?? false,
    googleProviderDisabled: values.get("GOOGLE_PROVIDER_DISABLED") ?? false,
    resolvedFrom,
  };
}
