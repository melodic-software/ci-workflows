/// <reference path="./standards-policy-ratchets.d.ts" />
/**
 * Thin typed TypeScript adapter delegating policy-ratchet evaluation to the
 * synced read-only `melodic-software/standards` policy-ratchets engine SSOT
 * and rendering automation-core `StageReport` / step-summary output.
 */

import { DEFAULT_CONFIG_PATH } from "#shared/configuration/index.ts";
import type { StageReport } from "#shared/kernel/index.ts";
import { renderStageStepSummary } from "#shared/presentation/index.ts";

import type {
  DiffMutationReport,
  EvaluatePolicyRatchetsInput,
  PolicyRatchetConfigInput,
  PolicyRatchetsResult,
  RatchetViolationFinding,
  ResolvedPolicyRatchetSettings,
  WorkflowStructuralFinding,
} from "./policy-ratchet-types.ts";
import {
  BIDI_UNICODE_REGEX,
  BINARY_EXTENSIONS,
  CODEPOINT_RULES,
  classifyCodePoint,
  decodeBidiCandidateBytes,
  evaluateBidiUnicode,
  evaluateCantFailTests,
  evaluateContextBudgets,
  evaluateDeepParentTraversals,
  evaluateDiffMutationReport,
  evaluateFunctionParams,
  evaluateInlineRunLines,
  evaluateInlineScriptLines,
  formatCodePoint,
  hasUtf16Bom,
  isBinaryPath,
  isKnownTextPath,
  isValidUtf8,
  maskJsLiterals,
  scanBytesForBidiUnicode,
  scanRepositoryEntriesForBidiUnicode,
  scanTextForBidiUnicode,
  TEXT_BASENAMES,
  TEXT_EXTENSIONS,
} from "./standards/components/policy-ratchets/lib/code-scanners.mjs";
import {
  DEFAULT_RATCHETS,
  evaluatePolicyRatchets as evaluateStandardsPolicyRatchets,
  resolvePolicyRatchetSettings,
} from "./standards/components/policy-ratchets/lib/evaluator.mjs";
import {
  evaluateActionShaPins,
  evaluateEnvScripts,
  evaluateIfFormatPacking,
  evaluateJobTimeouts,
  evaluateLegacyGithubJs,
  evaluateWorkflowAndActionInputs,
  evaluateWorkflowComments,
  evaluateWorkflowIfComplexity,
  evaluateWorkflowLineCount,
} from "./standards/components/policy-ratchets/lib/workflow-scanners.mjs";

export {
  BIDI_UNICODE_REGEX,
  BINARY_EXTENSIONS,
  CODEPOINT_RULES,
  classifyCodePoint,
  DEFAULT_RATCHETS,
  decodeBidiCandidateBytes,
  type EvaluatePolicyRatchetsInput,
  evaluateActionShaPins,
  evaluateBidiUnicode,
  evaluateCantFailTests,
  evaluateContextBudgets,
  evaluateDeepParentTraversals,
  evaluateDiffMutationReport,
  evaluateEnvScripts,
  evaluateFunctionParams,
  evaluateIfFormatPacking,
  evaluateInlineRunLines,
  evaluateInlineScriptLines,
  evaluateJobTimeouts,
  evaluateLegacyGithubJs,
  evaluateWorkflowAndActionInputs,
  evaluateWorkflowComments,
  evaluateWorkflowIfComplexity,
  evaluateWorkflowLineCount,
  formatCodePoint,
  hasUtf16Bom,
  isBinaryPath,
  isKnownTextPath,
  isValidUtf8,
  maskJsLiterals,
  type PolicyRatchetConfigInput,
  type PolicyRatchetsResult,
  type RatchetViolationFinding,
  type ResolvedPolicyRatchetSettings,
  resolvePolicyRatchetSettings,
  scanBytesForBidiUnicode,
  scanRepositoryEntriesForBidiUnicode,
  scanTextForBidiUnicode,
  TEXT_BASENAMES,
  TEXT_EXTENSIONS,
  type WorkflowStructuralFinding,
};

function buildPolicyRatchetsReport(params: {
  readonly configPath: string;
  readonly filesCount: number;
  readonly mode: "auto" | "enforcing" | "advisory";
  readonly buckets: {
    readonly blockingFindings: readonly RatchetViolationFinding[];
    readonly advisoryFindings: readonly RatchetViolationFinding[];
  };
  readonly mutationReport: DiffMutationReport;
}): StageReport {
  const { buckets, configPath, filesCount, mode, mutationReport } = params;
  const ok = buckets.blockingFindings.length === 0;
  return Object.freeze({
    stageId: `policy-ratchets (${configPath})`,
    status: ok ? ("pass" as const) : ("fail" as const),
    summary: ok
      ? `0 blocking finding(s), ${String(buckets.advisoryFindings.length)} advisory warning(s)`
      : `${String(buckets.blockingFindings.length)} blocking ratchet violation(s)`,
    metrics: Object.freeze({
      filesScanned: filesCount,
      blockingFindings: buckets.blockingFindings.length,
      advisoryFindings: buckets.advisoryFindings.length,
      mode,
      mutationStatus: mutationReport.status,
      survivingDiffMutants: mutationReport.survived,
    }),
    ...(buckets.blockingFindings.length > 0
      ? {
          findings: Object.freeze(
            buckets.blockingFindings.map((f) =>
              Object.freeze({
                severity: "error" as const,
                message: `${f.file}${f.line ? `:${String(f.line)}` : ""}: [${f.rule}] ${f.message}`,
              }),
            ),
          ),
        }
      : {}),
  });
}

/** Build the stage report and step summary for already-classified findings. */
export function summarizePolicyRatchets(
  params: Parameters<typeof buildPolicyRatchetsReport>[0],
): { readonly report: StageReport; readonly summaryMarkdown: string } {
  const report = buildPolicyRatchetsReport(params);
  return Object.freeze({
    report,
    summaryMarkdown: renderStageStepSummary(report),
  });
}

/**
 * Evaluate all `automation.json` `checks.ratchets` rules with monotonic baseline comparison.
 */
export function evaluatePolicyRatchets(
  input: EvaluatePolicyRatchetsInput,
): PolicyRatchetsResult {
  const configPath = input.configPath ?? DEFAULT_CONFIG_PATH;
  const coreResult = evaluateStandardsPolicyRatchets(input);
  const { report, summaryMarkdown } = summarizePolicyRatchets({
    configPath,
    filesCount: input.files.length,
    mode: coreResult.mode,
    buckets: coreResult,
    mutationReport: coreResult.mutationReport,
  });
  return Object.freeze({
    ok: coreResult.ok,
    mode: coreResult.mode,
    blockingFindings: Object.freeze(coreResult.blockingFindings),
    advisoryFindings: Object.freeze(coreResult.advisoryFindings),
    mutationReport: coreResult.mutationReport,
    report,
    summaryMarkdown,
  });
}
