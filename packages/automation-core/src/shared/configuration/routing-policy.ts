import type { EffectiveSwitches } from "./switches.ts";

export function activeBreaker(provider: string, switches: EffectiveSwitches): string | undefined {
  switch (provider) {
    case "anthropic":
      return switches.anthropicProviderDisabled ? "ANTHROPIC_PROVIDER_DISABLED" : undefined;
    default:
      return undefined;
  }
}
