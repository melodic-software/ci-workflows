import { HARNESS_PROVIDER_MAP, PROVIDER_CREDENTIAL_ENV } from "./catalog.ts";
import { normalizeStageKey } from "./stage-normalization.ts";
import type { EffectiveSwitches } from "./switches.ts";
import type {
  HarnessId,
  ProviderId,
  ResolvedAutomationConfig,
} from "./types.ts";

export interface StageGrantResolution {
  readonly stageId: string;
  readonly harness: HarnessId;
  readonly provider: ProviderId;
  readonly meteredApiKeysEnabled: boolean;
  readonly credentialEnvVar: string;
  readonly allowedEffects: readonly string[];
}

const READ_ONLY_CAPABILITY_STAGES = new Set([
  "repository-checks",
  "code-review",
  "security-review",
  "spec-verify",
  "specVerify",
  "exploration",
  "architecture-scanning",
  "telemetry-analysis",
]);

/** Resolve effective execution grants and credential variable names cleanly without reading secrets. */
export function resolveStageGrants(
  stageId: string,
  config: ResolvedAutomationConfig,
  switches: EffectiveSwitches,
): StageGrantResolution {
  const canonicalId = normalizeStageKey(stageId);
  const stageExec =
    config.execution.stages[canonicalId] ?? config.execution.stages[stageId];
  const harness = stageExec?.harness ?? config.execution.defaultHarness;
  const provider = HARNESS_PROVIDER_MAP[harness];
  const credentialEnvVar =
    config.secrets.envMapping[provider] ?? PROVIDER_CREDENTIAL_ENV[provider];
  const configuredEffects =
    config.capabilities[canonicalId]?.allowedEffects ??
    config.capabilities[stageId]?.allowedEffects;
  const allowedEffects =
    configuredEffects ??
    (READ_ONLY_CAPABILITY_STAGES.has(canonicalId) ||
    READ_ONLY_CAPABILITY_STAGES.has(stageId)
      ? ["read-only"]
      : ["read-only", "comment", "pull-request-write"]);

  return {
    stageId: canonicalId,
    harness,
    provider,
    meteredApiKeysEnabled: switches.meteredApiKeysEnabled,
    credentialEnvVar,
    allowedEffects,
  };
}
