import { DEFAULT_MODEL_LEVEL, MODEL_LEVELS } from "#shared/kernel/index.ts";

import type { EffortLevel, HarnessId, ModelLevel, ProviderId } from "./types.ts";

export { DEFAULT_MODEL_LEVEL, MODEL_LEVELS };

export const MODEL_LEVEL_RANK: Readonly<Record<ModelLevel, number>> = {
  fast: 1,
  balanced: 2,
  strong: 3,
  frontier: 4,
};

export const EFFORT_ESCALATION: readonly EffortLevel[] = ["low", "medium", "high", "xhigh"];

export function higherEffort(
  escalation: EffortLevel | undefined,
  effort: EffortLevel | undefined,
): EffortLevel | undefined {
  if (escalation === undefined || effort === undefined) return escalation;
  return EFFORT_ESCALATION.indexOf(effort) > EFFORT_ESCALATION.indexOf(escalation)
    ? effort
    : escalation;
}

export const PROVIDER_CREDENTIAL_ENV: Readonly<Record<ProviderId, string>> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  google: "GEMINI_API_KEY",
};

export const HARNESS_PROVIDER_MAP: Readonly<Record<HarnessId, ProviderId>> = {
  "claude-code": "anthropic",
  codex: "openai",
  gemini: "google",
};

export const HARNESS_SET: ReadonlySet<HarnessId> = new Set(
  Object.keys(HARNESS_PROVIDER_MAP) as HarnessId[],
);

export function resolveModelLevelForAdapter(
  requestedLevel: ModelLevel,
  minimumLevel: ModelLevel = DEFAULT_MODEL_LEVEL,
): ModelLevel {
  const requestedRank = MODEL_LEVEL_RANK[requestedLevel];
  const minRank = MODEL_LEVEL_RANK[minimumLevel];
  return requestedRank >= minRank ? requestedLevel : minimumLevel;
}
