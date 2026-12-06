/**
 * Pure-TS aggregator for `.factory.json` `checks.ratchets` evaluation.
 * Zero filesystem, process, or network imports.
 */

import { DEFAULT_FACTORY_CONFIG_PATH } from "../../shared/constants.mjs";
import { renderStageStepSummary } from "../../shared/step-summary-format.ts";
import type { ResolvedFactoryConfig, StageReport } from "../../shared/types.ts";
import { evaluateCantFailTests } from "./cant-fail-scanner.ts";
import {
  evaluateDeepParentTraversals,
  evaluateInlineScriptLines,
  evaluateMutationSignal,
  type MutationReportInput,
  type MutationSignalEvaluation,
} from "./quality-ratchet-scanners.ts";
import {
  BIDI_UNICODE_REGEX,
  DEFAULT_RATCHETS,
  evaluateBidiUnicode,
  evaluateContextBudgets,
  evaluateFunctionParams,
  evaluateInlineRunLines,
  type FileContentInput,
} from "./ratchet-scanners.ts";

export {
  BIDI_UNICODE_REGEX,
  evaluateBidiUnicode,
  evaluateCantFailTests,
  evaluateContextBudgets,
  evaluateDeepParentTraversals,
  evaluateFunctionParams,
  evaluateInlineRunLines,
  evaluateInlineScriptLines,
  evaluateMutationSignal,
};

export interface RatchetViolationFinding {
  readonly rule: string;
  readonly severity: "error" | "warning";
  readonly file: string;
  readonly line?: number;
  readonly message: string;
}

export interface EvaluateFactoryRatchetsInput {
  readonly files: readonly FileContentInput[];
  readonly baseFiles?: readonly FileContentInput[];
  readonly changedFiles?: readonly string[];
  readonly mutationReport?: MutationReportInput | null;
  readonly ratchets?: Partial<ResolvedFactoryConfig["checks"]["ratchets"]>;
  readonly mode?: "auto" | "enforcing" | "advisory";
  readonly configPath?: string;
}

export interface FactoryRatchetsResult {
  readonly ok: boolean;
  readonly mode: "auto" | "enforcing" | "advisory";
  readonly blockingFindings: readonly RatchetViolationFinding[];
  readonly advisoryFindings: readonly (RatchetViolationFinding & {
    readonly severity: "warning";
  })[];
  readonly mutationSignal: MutationSignalEvaluation;
  readonly report: StageReport;
  readonly summaryMarkdown: string;
}

/**
 * Evaluate all `.factory.json` `checks.ratchets` rules.
 */
export function evaluateFactoryRatchets(
  input: EvaluateFactoryRatchetsInput,
): FactoryRatchetsResult {
  const mode: "auto" | "enforcing" | "advisory" =
    input.mode === "enforcing" || input.mode === "advisory"
      ? input.mode
      : "auto";
  const configPath = input.configPath ?? DEFAULT_FACTORY_CONFIG_PATH;
  const ratchets = {
    maxInlineRunLines:
      input.ratchets?.maxInlineRunLines ?? DEFAULT_RATCHETS.maxInlineRunLines,
    maxInlineScriptLines:
      input.ratchets?.maxInlineScriptLines ??
      DEFAULT_RATCHETS.maxInlineScriptLines,
    maxParams: input.ratchets?.maxParams ?? DEFAULT_RATCHETS.maxParams,
    bidiUnicode: input.ratchets?.bidiUnicode ?? DEFAULT_RATCHETS.bidiUnicode,
    noDeepParentTraversal:
      input.ratchets?.noDeepParentTraversal ??
      DEFAULT_RATCHETS.noDeepParentTraversal,
    cantFailTests:
      input.ratchets?.cantFailTests ?? DEFAULT_RATCHETS.cantFailTests,
    mutationMinKillRatePct:
      input.ratchets?.mutationMinKillRatePct ??
      DEFAULT_RATCHETS.mutationMinKillRatePct,
    contextBudgetsKb:
      input.ratchets?.contextBudgetsKb ?? DEFAULT_RATCHETS.contextBudgetsKb,
  };

  const bidiFindings = evaluateBidiUnicode(input.files, ratchets.bidiUnicode);
  const budgetFindings = evaluateContextBudgets(
    input.files,
    ratchets.contextBudgetsKb,
  );
  const runFindings = evaluateInlineRunLines(
    input.files,
    ratchets.maxInlineRunLines,
  );
  const scriptFindings = evaluateInlineScriptLines(
    input.files,
    ratchets.maxInlineScriptLines,
  );
  const paramFindings = evaluateFunctionParams(input.files, ratchets.maxParams);
  const traversalFindings = evaluateDeepParentTraversals(
    input.files,
    ratchets.noDeepParentTraversal,
  );
  const cantFailFindings = evaluateCantFailTests(
    input.files,
    ratchets.cantFailTests,
  );
  const mutationSignal = evaluateMutationSignal({
    ...(input.mutationReport !== undefined
      ? { mutationReport: input.mutationReport }
      : {}),
    ...(input.changedFiles !== undefined
      ? { changedFiles: input.changedFiles }
      : {}),
    minKillRatePct: ratchets.mutationMinKillRatePct,
  });

  const blockingFindings: RatchetViolationFinding[] = [];
  const advisoryFindings: (RatchetViolationFinding & {
    readonly severity: "warning";
  })[] = [];

  const hasBase = Array.isArray(input.baseFiles);
  const baseBudgetFindings = hasBase
    ? evaluateContextBudgets(input.baseFiles ?? [], ratchets.contextBudgetsKb)
    : null;
  const baseBudgetBytesByFile = baseBudgetFindings
    ? new Map(baseBudgetFindings.map((item) => [item.file, item.actualBytes]))
    : null;

  for (const item of bidiFindings) {
    if (item.severity === "error" && mode !== "advisory") {
      blockingFindings.push(item);
    } else {
      advisoryFindings.push(
        Object.freeze({ ...item, severity: "warning" as const }),
      );
    }
  }
  for (const item of budgetFindings) {
    const baseBytes = baseBudgetBytesByFile?.get(item.file) ?? 0;
    const isBlocking =
      mode === "enforcing" ||
      (mode === "auto" &&
        baseBudgetBytesByFile !== null &&
        item.actualBytes > baseBytes);
    if (isBlocking) {
      blockingFindings.push(item);
    } else {
      advisoryFindings.push(
        Object.freeze({ ...item, severity: "warning" as const }),
      );
    }
  }

  const groupByFile = <
    T extends {
      readonly file: string;
      readonly actual: number;
      readonly name?: string;
    },
  >(
    list: readonly T[],
  ): Map<string, T[]> => {
    const grouped = new Map<string, T[]>();
    for (const item of list) {
      const bucket = grouped.get(item.file) ?? [];
      bucket.push(item);
      grouped.set(item.file, bucket);
    }
    return grouped;
  };

  const baseRunFindings = hasBase
    ? evaluateInlineRunLines(input.baseFiles ?? [], ratchets.maxInlineRunLines)
    : null;
  const baseScriptFindings = hasBase
    ? evaluateInlineScriptLines(
        input.baseFiles ?? [],
        ratchets.maxInlineScriptLines,
      )
    : null;
  const baseParamFindings = hasBase
    ? evaluateFunctionParams(input.baseFiles ?? [], ratchets.maxParams)
    : null;
  const baseTraversalFindings = hasBase
    ? evaluateDeepParentTraversals(
        input.baseFiles ?? [],
        ratchets.noDeepParentTraversal,
      )
    : null;
  const baseCantFailFindings = hasBase
    ? evaluateCantFailTests(input.baseFiles ?? [], ratchets.cantFailTests)
    : null;

  const classifyRatchetFindings = (
    items: readonly {
      readonly rule: string;
      readonly file: string;
      readonly line: number;
      readonly actual: number;
      readonly name?: string;
      readonly severity?: "error" | "warning";
      readonly message: string;
    }[],
    baseItems:
      | readonly {
          readonly file: string;
          readonly actual: number;
          readonly name?: string;
        }[]
      | null,
  ): void => {
    const baseByFile = baseItems ? groupByFile(baseItems) : null;
    const headByFile = groupByFile(items);
    for (const [file, headList] of headByFile.entries()) {
      const baseList = baseByFile?.get(file) ?? [];
      const baseSizes = baseList.map((b) => b.actual).sort((a, b) => b - a);
      const baseMaxByName = new Map<string, number>();
      for (const b of baseList) {
        if (b.name !== undefined) {
          const prev = baseMaxByName.get(b.name) ?? 0;
          if (b.actual > prev) baseMaxByName.set(b.name, b.actual);
        }
      }
      const rankedHead = [...headList].sort((a, b) => b.actual - a.actual);
      for (let idx = 0; idx < rankedHead.length; idx += 1) {
        const item = rankedHead[idx];
        if (!item) continue;
        const baseSlotSize = baseSizes[idx] ?? 0;
        const grewBySlot = item.actual > baseSlotSize;
        const baseNamedSize =
          item.name !== undefined ? baseMaxByName.get(item.name) : undefined;
        const grewByName =
          baseNamedSize !== undefined && item.actual > baseNamedSize;
        const canBlock = item.severity !== "warning";
        const isBlocking =
          canBlock &&
          (mode === "enforcing" ||
            (mode === "auto" &&
              baseByFile !== null &&
              (grewBySlot || grewByName)));
        if (isBlocking) {
          blockingFindings.push(
            Object.freeze({
              rule: item.rule,
              severity: "error" as const,
              file: item.file,
              line: item.line,
              message: item.message,
            }),
          );
        } else {
          advisoryFindings.push(
            Object.freeze({
              rule: item.rule,
              severity: "warning" as const,
              file: item.file,
              line: item.line,
              message: item.message,
            }),
          );
        }
      }
    }
  };

  classifyRatchetFindings(runFindings, baseRunFindings);
  classifyRatchetFindings(scriptFindings, baseScriptFindings);
  classifyRatchetFindings(paramFindings, baseParamFindings);
  classifyRatchetFindings(traversalFindings, baseTraversalFindings);
  classifyRatchetFindings(cantFailFindings, baseCantFailFindings);

  for (const item of mutationSignal.findings) {
    if (mode !== "advisory") {
      blockingFindings.push(
        Object.freeze({
          rule: item.rule,
          severity: "error" as const,
          file: item.file,
          message: item.message,
        }),
      );
    } else {
      advisoryFindings.push(
        Object.freeze({
          rule: item.rule,
          severity: "warning" as const,
          file: item.file,
          message: item.message,
        }),
      );
    }
  }

  const ok = blockingFindings.length === 0;
  const report: StageReport = Object.freeze({
    stageId: `factory-ratchets (${configPath})`,
    status: ok ? ("pass" as const) : ("fail" as const),
    summary: ok
      ? `0 blocking finding(s), ${String(advisoryFindings.length)} advisory warning(s)`
      : `${String(blockingFindings.length)} blocking ratchet violation(s)`,
    metrics: Object.freeze({
      filesScanned: input.files.length,
      blockingFindings: blockingFindings.length,
      advisoryFindings: advisoryFindings.length,
      mode,
      mutationStatus: mutationSignal.status,
      ...(mutationSignal.killRatePct !== null
        ? { mutationKillRatePct: mutationSignal.killRatePct }
        : {}),
    }),
    ...(blockingFindings.length > 0
      ? {
          findings: Object.freeze(
            blockingFindings.map((f) =>
              Object.freeze({
                severity: "error" as const,
                message: `${f.file}${f.line ? `:${String(f.line)}` : ""}: [${f.rule}] ${f.message}`,
              }),
            ),
          ),
        }
      : {}),
  });

  return Object.freeze({
    ok,
    mode,
    blockingFindings: Object.freeze(blockingFindings),
    advisoryFindings: Object.freeze(advisoryFindings),
    mutationSignal,
    report,
    summaryMarkdown: renderStageStepSummary(report),
  });
}
