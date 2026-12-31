import { resolveSemanticClassifierMode } from "#shared/configuration/index.ts";
import type {
  MergeRiskAssessment,
  PullFileIR,
  SemanticClassifierConfig,
} from "#shared/kernel/index.ts";
import { stripBiDiControlChars } from "#shared/presentation/index.ts";

import { resolveModeForChange } from "./classifier-verdict.ts";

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

export function shouldRunSemanticClassifier(
  input: ShouldRunSemanticClassifierInput,
): SemanticClassifierRunDecision {
  const configured = resolveSemanticClassifierMode(input.config?.mode);
  const mode = resolveModeForChange(configured, input.policySelfEdit);
  const enabled = input.policySelfEdit || (input.config?.enabled ?? mode !== "off");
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
      reason: "AI stages are disabled by a kill switch",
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

export function buildSemanticClassifierContext(
  input: BuildClassifierContextInput,
): SemanticClassifierContextPayload {
  const cap = Math.max(1, Math.trunc(input.maxFilesListed ?? DEFAULT_MAX_FILES_LISTED));
  const listedFiles = input.files.slice(0, cap);
  const listed = listedFiles.map((file) =>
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
    prTitle: stripBiDiControlChars(input.prTitle).trim().slice(0, 240),
    deterministicPreFilter: Object.freeze({
      score: input.deterministicAssessment.score,
      tier: input.deterministicAssessment.tier,
      escalateToLlm: input.deterministicAssessment.escalateToLlm,
      signalIds: Object.freeze(input.deterministicAssessment.signals.map((s) => s.id)),
      filesAnalyzed: input.deterministicAssessment.filesAnalyzed,
      totalChangedLines: input.deterministicAssessment.totalChangedLines,
      truncated: input.deterministicAssessment.truncated,
    }),
    policyGovernance: Object.freeze({
      policySelfEdit: input.policySelfEdit,
      policySelfEditPaths: Object.freeze([...(input.policySelfEditPaths ?? [])]),
      breakGlassEligible: input.breakGlassEligible,
      breakGlassReason: (input.breakGlassReason ?? "").trim(),
    }),
    priorApprovalSha: (input.priorApprovalSha ?? "").trim(),
    files: Object.freeze(listed),
    filesOmitted,
  });
}
