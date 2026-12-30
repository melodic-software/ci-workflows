import type { EffectiveSwitches } from "./switches.ts";

interface ProviderKillSwitchBinding {
  readonly envVar: string;
  readonly isDisabled: (switches: EffectiveSwitches) => boolean;
}

const PROVIDER_KILL_SWITCHES: Readonly<Record<string, ProviderKillSwitchBinding>> = Object.freeze({
  anthropic: {
    envVar: "ANTHROPIC_PROVIDER_DISABLED",
    isDisabled: (switches) => switches.anthropicProviderDisabled,
  },
  openai: {
    envVar: "OPENAI_PROVIDER_DISABLED",
    isDisabled: (switches) => switches.openaiProviderDisabled,
  },
  google: {
    envVar: "GOOGLE_PROVIDER_DISABLED",
    isDisabled: (switches) => switches.googleProviderDisabled,
  },
});

export function activeKillSwitch(
  provider: string,
  switches: EffectiveSwitches,
): string | undefined {
  const binding = PROVIDER_KILL_SWITCHES[provider.trim().toLowerCase()];
  if (binding === undefined || !binding.isDisabled(switches)) {
    return undefined;
  }
  return binding.envVar;
}
