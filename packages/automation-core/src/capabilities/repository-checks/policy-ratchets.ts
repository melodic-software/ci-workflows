/**
 * Pure-TS facade and evaluator for policy ratchets (`checks.ratchets`).
 * Enforces monotonic context budgets, inline run/script limits, parameter ceilings,
 * deep parent traversal limits, can't-fail test guards, BiDi/UTF-8 validation, and
 * diff-scoped surviving-mutant reporting (with zero numeric percentage kill-rate gate).
 * Zero filesystem, process, or network imports.
 */

import { DEFAULT_CONFIG_PATH } from "#shared/configuration/index.ts";
import type { StageReport } from "#shared/kernel/index.ts";
import { renderStageStepSummary } from "#shared/presentation/index.ts";

import { evaluateCantFailTests } from "./cant-fail-scanner.ts";
import {
  type PolicyRatchetConfigInput,
  type PolicyRatchetOverrides,
  type ResolvedPolicyRatchetSettings,
  resolvePolicyRatchetSettings,
} from "./policy-ratchet-settings.ts";
import {
  type DiffMutationReport,
  evaluateDeepParentTraversals,
  evaluateDiffMutationReport,
  evaluateInlineScriptLines,
  type MutationReportInput,
} from "./quality-ratchets.ts";
import {
  type BaseBudgetUsage,
  classifyDirectFindings,
  classifyMonotonicFindings,
  type RatchetBucket,
  type RatchetViolationFinding,
} from "./ratchet-classifier.ts";
import {
  type ContextBudgetFinding,
  DEFAULT_RATCHETS,
  evaluateBidiUnicode,
  evaluateContextBudgets,
  evaluateFunctionParams,
  evaluateInlineRunLines,
  type FileContentInput,
} from "./ratchet-scanners.ts";
import {
  evaluateEnvScripts,
  evaluateIfFormatPacking,
  evaluateWorkflowComments,
  evaluateWorkflowIfComplexity,
  evaluateWorkflowLineCount,
  type WorkflowStructuralFinding,
} from "./workflow-ast-scanner.ts";
import { evaluateWorkflowAndActionInputs } from "./workflow-input-scanner.ts";
import {
  evaluateActionShaPins,
  evaluateJobTimeouts,
  evaluateLegacyGithubJs,
} from "./workflow-policy-scanners.ts";

export {
  DEFAULT_RATCHETS,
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
  type PolicyRatchetConfigInput,
  type RatchetViolationFinding,
  type ResolvedPolicyRatchetSettings,
  resolvePolicyRatchetSettings,
  type WorkflowStructuralFinding,
};

export interface EvaluatePolicyRatchetsInput {
  readonly files: readonly FileContentInput[];
  readonly baseFiles?: readonly FileContentInput[];
  readonly changedFiles?: readonly string[];
  readonly gitBinaryPaths?: ReadonlySet<string>;
  readonly mutationReport?: MutationReportInput | null;
  readonly ratchets?: PolicyRatchetOverrides;
  readonly mode?: "auto" | "enforcing" | "advisory";
  readonly configPath?: string;
}

export interface PolicyRatchetsResult {
  readonly ok: boolean;
  readonly mode: "auto" | "enforcing" | "advisory";
  readonly blockingFindings: readonly RatchetViolationFinding[];
  readonly advisoryFindings: readonly (RatchetViolationFinding & {
    readonly severity: "warning";
  })[];
  readonly mutationReport: DiffMutationReport;
  readonly report: StageReport;
  readonly summaryMarkdown: string;
}

function collectMonotonicEvaluationPairs(
  files: readonly FileContentInput[],
  baseFiles: readonly FileContentInput[] | null,
  ratchets: ResolvedPolicyRatchetSettings,
) {
  return [
    [
      evaluateInlineRunLines(files, ratchets.maxInlineRunLines),
      baseFiles
        ? evaluateInlineRunLines(baseFiles, ratchets.maxInlineRunLines)
        : null,
    ],
    [
      evaluateInlineScriptLines(files, ratchets.maxInlineScriptLines),
      baseFiles
        ? evaluateInlineScriptLines(baseFiles, ratchets.maxInlineScriptLines)
        : null,
    ],
    [
      evaluateFunctionParams(files, ratchets.maxParams),
      baseFiles ? evaluateFunctionParams(baseFiles, ratchets.maxParams) : null,
    ],
    [
      evaluateDeepParentTraversals(files, ratchets.noDeepParentTraversal),
      baseFiles
        ? evaluateDeepParentTraversals(
            baseFiles,
            ratchets.noDeepParentTraversal,
          )
        : null,
    ],
    [
      evaluateCantFailTests(files, ratchets.cantFailTests),
      baseFiles
        ? evaluateCantFailTests(baseFiles, ratchets.cantFailTests)
        : null,
    ],
    [
      evaluateEnvScripts(files, ratchets.banEnvScripts),
      baseFiles ? evaluateEnvScripts(baseFiles, ratchets.banEnvScripts) : null,
    ],
    [
      evaluateWorkflowIfComplexity(files, ratchets.maxIfOperators),
      baseFiles
        ? evaluateWorkflowIfComplexity(baseFiles, ratchets.maxIfOperators)
        : null,
    ],
    [
      evaluateIfFormatPacking(files, ratchets.banIfFormatPacking),
      baseFiles
        ? evaluateIfFormatPacking(baseFiles, ratchets.banIfFormatPacking)
        : null,
    ],
    [
      evaluateWorkflowAndActionInputs(
        files,
        ratchets.maxWorkflowInputs,
        ratchets.maxActionInputs,
        ratchets.maxWorkflowInputsByFile,
      ),
      baseFiles
        ? evaluateWorkflowAndActionInputs(
            baseFiles,
            ratchets.maxWorkflowInputs,
            ratchets.maxActionInputs,
            ratchets.maxWorkflowInputsByFile,
          )
        : null,
    ],
    [
      evaluateWorkflowComments(files, ratchets.zeroWorkflowComments),
      baseFiles
        ? evaluateWorkflowComments(baseFiles, ratchets.zeroWorkflowComments)
        : null,
    ],
    [
      evaluateWorkflowLineCount(files, ratchets.maxWorkflowLines),
      baseFiles
        ? evaluateWorkflowLineCount(baseFiles, ratchets.maxWorkflowLines)
        : null,
    ],
    [
      evaluateJobTimeouts(files, ratchets.requireJobTimeout),
      baseFiles
        ? evaluateJobTimeouts(baseFiles, ratchets.requireJobTimeout)
        : null,
    ],
    [
      evaluateActionShaPins(files, ratchets.requireShaPins, {
        strict: ratchets.requireShaPinsStrict,
      }),
      baseFiles
        ? evaluateActionShaPins(baseFiles, ratchets.requireShaPins, {
            strict: ratchets.requireShaPinsStrict,
          })
        : null,
    ],
    [
      evaluateLegacyGithubJs(files, ratchets.banLegacyGithubJs),
      baseFiles
        ? evaluateLegacyGithubJs(baseFiles, ratchets.banLegacyGithubJs)
        : null,
    ],
  ] as const;
}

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

function buildBaseBudgetByFile(
  baseFindings: readonly ContextBudgetFinding[],
): Map<string, BaseBudgetUsage> {
  const byFile = new Map<string, { bytes: number; lines: number }>();
  for (const item of baseFindings) {
    const prev = byFile.get(item.file) ?? { bytes: 0, lines: 0 };
    if (typeof item.maxBytes === "number") {
      prev.bytes = Math.max(prev.bytes, item.actualBytes);
    }
    if (typeof item.maxLines === "number") {
      prev.lines = Math.max(prev.lines, item.actualLines ?? 0);
    }
    byFile.set(item.file, prev);
  }
  return byFile;
}

/**
 * Evaluate all `automation.json` `checks.ratchets` rules with monotonic baseline comparison.
 */
export function evaluatePolicyRatchets(
  input: EvaluatePolicyRatchetsInput,
): PolicyRatchetsResult {
  const ratchets = resolvePolicyRatchetSettings(input.ratchets);
  const mode: "auto" | "enforcing" | "advisory" =
    input.mode === "enforcing" || input.mode === "advisory"
      ? input.mode
      : (ratchets.mode ?? "auto");
  const configPath = input.configPath ?? DEFAULT_CONFIG_PATH;
  const mutationReport = evaluateDiffMutationReport({
    ...(input.mutationReport === undefined
      ? {}
      : { mutationReport: input.mutationReport }),
    ...(input.changedFiles === undefined
      ? {}
      : { changedFiles: input.changedFiles }),
  });

  const buckets: RatchetBucket = { blockingFindings: [], advisoryFindings: [] };
  const baseFiles = Array.isArray(input.baseFiles) ? input.baseFiles : null;
  const baseBudgetByFile = baseFiles
    ? buildBaseBudgetByFile(
        evaluateContextBudgets(
          baseFiles,
          ratchets.contextBudgetsKb,
          ratchets.contextBudgets,
        ),
      )
    : null;

  classifyDirectFindings({
    bidiFindings: evaluateBidiUnicode(
      input.files,
      ratchets.bidiUnicode,
      input.gitBinaryPaths,
      ratchets.bidiUnicodeExclude,
    ),
    budgetFindings: evaluateContextBudgets(
      input.files,
      ratchets.contextBudgetsKb,
      ratchets.contextBudgets,
    ),
    baseBudgetByFile,
    mode,
    buckets,
  });

  for (const [headItems, baseItems] of collectMonotonicEvaluationPairs(
    input.files,
    baseFiles,
    ratchets,
  )) {
    classifyMonotonicFindings({ items: headItems, baseItems, mode, buckets });
  }
  buckets.advisoryFindings.push(...mutationReport.findings);

  const report = buildPolicyRatchetsReport({
    configPath,
    filesCount: input.files.length,
    mode,
    buckets,
    mutationReport,
  });
  return Object.freeze({
    ok: buckets.blockingFindings.length === 0,
    mode,
    blockingFindings: Object.freeze(buckets.blockingFindings),
    advisoryFindings: Object.freeze(buckets.advisoryFindings),
    mutationReport,
    report,
    summaryMarkdown: renderStageStepSummary(report),
  });
}
