import type { AllowedEffect, HarnessId } from "#shared/kernel/index.ts";

export interface HarnessManifestSubset {
  readonly schemaVersion: 1;
  readonly harness: HarnessId;
  readonly stage: string;
  readonly capability?: string | undefined;
  readonly model: string;
  readonly maxTurns: number;
  readonly allowedTools: readonly string[];
  readonly allowedEffects: readonly AllowedEffect[];
  readonly hasOutputSchema: boolean;
  readonly skillCount: number;
}

export function buildHarnessManifestSubset(params: {
  readonly harness: HarnessId;
  readonly stage: string;
  readonly capability?: string | undefined;
  readonly model: string;
  readonly maxTurns: number;
  readonly allowedTools: readonly string[];
  readonly allowedEffects: readonly AllowedEffect[];
  readonly hasOutputSchema: boolean;
  readonly skills?: readonly string[] | undefined;
}): HarnessManifestSubset {
  return Object.freeze({
    schemaVersion: 1 as const,
    harness: params.harness,
    stage: params.stage,
    ...(params.capability === undefined ? {} : { capability: params.capability }),
    model: params.model,
    maxTurns: Math.max(1, Math.trunc(params.maxTurns)),
    allowedTools: Object.freeze([...params.allowedTools]),
    allowedEffects: Object.freeze([...params.allowedEffects]),
    hasOutputSchema: params.hasOutputSchema,
    skillCount: params.skills?.length ?? 0,
  });
}
