/**
 * Judge provenance selection for reduced PR review verdicts.
 * Zero Node builtins, zero I/O.
 */

import {
  type StickyJudgeProvenance,
  sanitizeJudgeProvenance,
} from "#shared/presentation/index.ts";

import type { JudgedStageKey } from "./verdict-types.ts";

export function selectReducedJudgeProvenance(params: {
  readonly codeVerdict: string;
  readonly codeProvenance: string;
  readonly securityVerdict: string;
  readonly securityProvenance: string;
  readonly specStatus: string;
  readonly specProvenance: string;
  readonly judgeProvenanceByStage?:
    | Readonly<Partial<Record<JudgedStageKey, StickyJudgeProvenance>>>
    | undefined;
}): StickyJudgeProvenance | undefined {
  if (!params.judgeProvenanceByStage) return undefined;
  const candidates: readonly {
    readonly key: JudgedStageKey;
    readonly active: boolean;
    readonly provenance: string;
  }[] = [
    {
      key: "code-review",
      active: params.codeVerdict !== "skip",
      provenance: params.codeProvenance,
    },
    {
      key: "security-review",
      active: params.securityVerdict !== "skip",
      provenance: params.securityProvenance,
    },
    {
      key: "spec-verify",
      active: params.specStatus !== "skip",
      provenance: params.specProvenance,
    },
  ];
  for (const candidate of candidates) {
    if (!candidate.active || candidate.provenance !== "") continue;
    const sanitized = sanitizeJudgeProvenance(
      params.judgeProvenanceByStage[candidate.key],
    );
    if (sanitized !== undefined) return sanitized;
  }
  return undefined;
}
