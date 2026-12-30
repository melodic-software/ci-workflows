import type { CappedOverflowTier, OverflowBillingSnapshot } from "./types.ts";

export function isOverflowTierHealthy(
  tier: CappedOverflowTier,
  overflowBilling: OverflowBillingSnapshot | undefined,
): {
  readonly healthy: boolean;
  readonly isUsedUp?: boolean;
  readonly errorMessage?: string | undefined;
} {
  if (tier.meterAdapter === "none") {
    return { healthy: true };
  }
  if (overflowBilling === undefined) {
    return {
      healthy: false,
      errorMessage: `Overflow meter snapshot missing for metered tier '${tier.id}'; holding the repository.`,
    };
  }
  if (overflowBilling.ok && !overflowBilling.configured) {
    return {
      healthy: false,
      errorMessage: `Overflow meter is unconfigured for metered tier '${tier.id}'; refusing repository overflow without live cap verification.`,
    };
  }
  if (!overflowBilling.ok) {
    return {
      healthy: false,
      errorMessage: `Overflow meter error (${overflowBilling.errorCode}): ${overflowBilling.errorMessage}`,
    };
  }
  if (overflowBilling.spendUsd !== null && overflowBilling.spendUsd >= tier.tripUsd) {
    return {
      healthy: false,
      isUsedUp: true,
      errorMessage: `Overflow tier '${tier.id}' reached $${overflowBilling.spendUsd} (>= $${tier.tripUsd} trip threshold).`,
    };
  }
  return { healthy: true };
}
