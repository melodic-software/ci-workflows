/**
 * Layer-2 `manifest.json` subset builder (`D4`) projecting strictly bounded stage metadata
 * into each harness driver without leaking unrelated repo files or secrets.
 */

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
  readonly pluginCount: number;
  readonly skillCount: number;
}

/** Constructs the deterministic Layer-2 manifest subset passed to harness preparation. */
export function buildHarnessManifestSubset(params: {
  readonly harness: HarnessId;
  readonly stage: string;
  readonly capability?: string | undefined;
  readonly model: string;
  readonly maxTurns: number;
  readonly allowedTools: readonly string[];
  readonly allowedEffects: readonly AllowedEffect[];
  readonly hasOutputSchema: boolean;
  readonly pluginDirs?: readonly string[] | undefined;
  readonly skills?: readonly string[] | undefined;
}): HarnessManifestSubset {
  return Object.freeze({
    schemaVersion: 1 as const,
    harness: params.harness,
    stage: params.stage,
    ...(params.capability !== undefined
      ? { capability: params.capability }
      : {}),
    model: params.model,
    maxTurns: Math.max(1, Math.trunc(params.maxTurns)),
    allowedTools: Object.freeze([...params.allowedTools]),
    allowedEffects: Object.freeze([...params.allowedEffects]),
    hasOutputSchema: params.hasOutputSchema,
    pluginCount: params.pluginDirs?.length ?? 0,
    skillCount: params.skills?.length ?? 0,
  });
}
