import assert from "node:assert/strict";
import test from "node:test";

import { resolveEffectiveSwitches } from "#shared/configuration/index.ts";
import type { HarnessId } from "#shared/kernel/index.ts";

import { selectPartitionFallback } from "./provider-catalog.ts";

const BOTH: readonly HarnessId[] = ["claude-code", "gemini"];
const METERED = { METERED_API_KEYS_ENABLED: "true" };

function choose(
  env: Record<string, string>,
  overrides: Partial<Parameters<typeof selectPartitionFallback>[0]> = {},
) {
  return selectPartitionFallback({
    primary: "claude",
    allowedHarnesses: BOTH,
    switches: resolveEffectiveSwitches(env),
    meteredAvailability: { google: true },
    ...overrides,
  });
}

test("partition fallback follows the permitted harness order and uses a distinct credential", () => {
  assert.deepEqual(choose(METERED), { provider: "anthropic", credentialKind: "fallback" });
  const googleFirst = { allowedHarnesses: [...BOTH].reverse() };
  assert.deepEqual(choose(METERED, googleFirst), { provider: "google", credentialKind: "api-key" });
  assert.equal(choose(METERED, { ...googleFirst, primary: "gemini" })?.provider, "anthropic");
  assert.equal(choose(METERED, { ...googleFirst, meteredAvailability: {} })?.provider, "anthropic");
  assert.equal(choose(METERED, { primary: "unknown" }), undefined);
  assert.equal(choose(METERED, { primary: "codex", allowedHarnesses: ["codex"] }), undefined);
});

test("a circuit breaker or absent cost opt-in removes a candidate without bypassing policy", () => {
  const noSubscription = { ANTHROPIC_PROVIDER_DISABLED: "true" };
  for (const raw of [undefined, "", "false", "True", "1"]) {
    assert.equal(
      choose({ ...noSubscription, ...(raw ? { METERED_API_KEYS_ENABLED: raw } : {}) }),
      undefined,
    );
  }
  const paidOnly = { ...METERED, ...noSubscription };
  assert.equal(choose(paidOnly)?.provider, "google");
  assert.equal(choose({ ...paidOnly, GOOGLE_PROVIDER_DISABLED: "true" }), undefined);
  assert.equal(choose(paidOnly, { allowedHarnesses: ["claude-code"] }), undefined);
  assert.equal(choose(paidOnly, { meteredAvailability: { openai: true } }), undefined);
  assert.equal(choose(paidOnly, { primary: "google" }), undefined);
});
