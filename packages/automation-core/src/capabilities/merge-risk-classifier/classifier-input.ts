/**
 * Pure two-layer merge-risk classifier input builder and pre-filter gate.
 * Composes zero-token deterministic `MergeRiskAssessment` with semantic frontier
 * classification over the 4 policy axes (Risk, Architecture, Decisions, Break-glass).
 * Zero Node builtins, zero I/O.
 */

import type {
  MergeRiskAssessment,
  PullFileIR,
  SemanticClassifierConfig,
} from "#shared/kernel/index.ts";

export interface ShouldRunSemanticClassifierInput {
  readonly config?: Partial<SemanticClassifierConfig> | undefined;
  readonly deterministicAssessment: MergeRiskAssessment;
  readonly policySelfEdit: boolean;
  readonly isDependabotAutoSkip?: boolean | undefined;
  readonly allAiDisabled?: boolean | undefined;
}

export interface SemanticClassifierRunDecision {
  readonly run: boolean;
  readonly effectiveMode: "off" | "advisory" | "enforcing";
  readonly reason: string;
}

export interface BuildClassifierContextInput {
  readonly headSha: string;
  readonly baseRef: string;
  readonly prNumber: number;
  readonly prTitle: string;
  readonly deterministicAssessment: MergeRiskAssessment;
  readonly files: readonly Pick<
    PullFileIR,
    "filename" | "status" | "additions" | "deletions" | "changes"
  >[];
  readonly policySelfEdit: boolean;
  readonly policySelfEditPaths?: readonly string[] | undefined;
  readonly breakGlassEligible: boolean;
  readonly breakGlassReason?: string | undefined;
  readonly priorApprovalSha?: string | undefined;
  readonly maxFilesListed?: number | undefined;
}

export interface SemanticClassifierContextPayload {
  readonly schemaVersion: 1;
  readonly headSha: string;
  readonly baseRef: string;
  readonly prNumber: number;
  readonly prTitle: string;
  readonly deterministicPreFilter: {
    readonly score: number;
    readonly tier: MergeRiskAssessment["tier"];
    readonly escalateToLlm: boolean;
    readonly signalIds: readonly string[];
    readonly filesAnalyzed: number;
    readonly totalChangedLines: number;
    readonly truncated: boolean;
  };
  readonly policyGovernance: {
    readonly policySelfEdit: boolean;
    readonly policySelfEditPaths: readonly string[];
    readonly breakGlassEligible: boolean;
    readonly breakGlassReason: string;
  };
  readonly priorApprovalSha: string;
  readonly files: readonly {
    readonly path: string;
    readonly status: string;
    readonly additions: number;
    readonly deletions: number;
  }[];
  readonly filesOmitted: number;
}

const DEFAULT_MAX_FILES_LISTED = 120;

/**
 * Layer-1 zero-token gate deciding whether Layer-2 semantic classification should run.
 * Defaults to `advisory` mode so precision/recall are measured before enforcing.
 */
export function shouldRunSemanticClassifier(
  input: ShouldRunSemanticClassifierInput,
): SemanticClassifierRunDecision {
  const mode = input.config?.mode ?? "advisory";
  const enabled = input.config?.enabled ?? mode !== "off";
  if (!enabled || mode === "off") {
    return Object.freeze({
      run: false,
      effectiveMode: "off",
      reason: "semanticClassifier is disabled or set to mode=off",
    });
  }
  if (input.allAiDisabled) {
    return Object.freeze({
      run: false,
      effectiveMode: mode,
      reason: "AI stages are disabled by circuit breaker switch",
    });
  }
  if (input.isDependabotAutoSkip && !input.policySelfEdit) {
    return Object.freeze({
      run: false,
      effectiveMode: mode,
      reason: "Dependabot auto-merge tier skips LLM classification",
    });
  }
  if (input.policySelfEdit) {
    return Object.freeze({
      run: true,
      effectiveMode: mode,
      reason: "policySelfEdit forces semantic classification",
    });
  }
  return Object.freeze({
    run: true,
    effectiveMode: mode,
    reason: `two-layer semantic classification enabled (mode=${mode}, deterministicTier=${input.deterministicAssessment.tier})`,
  });
}

/** Build a compact, bounded context payload for the semantic risk classifier. */
export function buildSemanticClassifierContext(
  input: BuildClassifierContextInput,
): SemanticClassifierContextPayload {
  const cap = Math.max(
    1,
    Math.trunc(input.maxFilesListed ?? DEFAULT_MAX_FILES_LISTED),
  );
  const listed = input.files.slice(0, cap).map((file) =>
    Object.freeze({
      path: file.filename,
      status: file.status || "modified",
      additions: Math.max(0, Math.trunc(file.additions ?? 0)),
      deletions: Math.max(0, Math.trunc(file.deletions ?? 0)),
    }),
  );
  const filesOmitted = Math.max(0, input.files.length - listed.length);

  return Object.freeze({
    schemaVersion: 1,
    headSha: input.headSha.trim(),
    baseRef: input.baseRef.trim() || "main",
    prNumber: Math.max(0, Math.trunc(input.prNumber)),
    prTitle: input.prTitle.trim().slice(0, 240),
    deterministicPreFilter: Object.freeze({
      score: input.deterministicAssessment.score,
      tier: input.deterministicAssessment.tier,
      escalateToLlm: input.deterministicAssessment.escalateToLlm,
      signalIds: Object.freeze(
        input.deterministicAssessment.signals.map((s) => s.id),
      ),
      filesAnalyzed: input.deterministicAssessment.filesAnalyzed,
      totalChangedLines: input.deterministicAssessment.totalChangedLines,
      truncated: input.deterministicAssessment.truncated,
    }),
    policyGovernance: Object.freeze({
      policySelfEdit: input.policySelfEdit,
      policySelfEditPaths: Object.freeze([
        ...(input.policySelfEditPaths ?? []),
      ]),
      breakGlassEligible: input.breakGlassEligible,
      breakGlassReason: (input.breakGlassReason ?? "").trim(),
    }),
    priorApprovalSha: (input.priorApprovalSha ?? "").trim(),
    files: Object.freeze(listed),
    filesOmitted,
  });
}
