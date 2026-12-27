import type { EffectiveSwitches } from "./switches.ts";

interface ProviderBreakerBinding {
  readonly envVar: string;
  readonly isDisabled: (switches: EffectiveSwitches) => boolean;
}

const PROVIDER_BREAKERS: Readonly<Record<string, ProviderBreakerBinding>> = Object.freeze({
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

export function activeBreaker(provider: string, switches: EffectiveSwitches): string | undefined {
  const binding = PROVIDER_BREAKERS[provider.trim().toLowerCase()];
  if (binding === undefined || !binding.isDisabled(switches)) {
    return undefined;
  }
  return binding.envVar;
}
