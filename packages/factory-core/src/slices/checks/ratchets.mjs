/**
 * Pure-JS aggregator for `.factory.json` `checks.ratchets` evaluation.
 * Zero filesystem, process, or network imports.
 */

import { DEFAULT_FACTORY_CONFIG_PATH } from "../../shared/constants.mjs";
import { renderStageStepSummary } from "../../shared/step-summary-format.mjs";
import {
  BIDI_UNICODE_REGEX,
  DEFAULT_RATCHETS,
  evaluateBidiUnicode,
  evaluateContextBudgets,
  evaluateFunctionParams,
  evaluateInlineRunLines,
} from "./ratchet-scanners.mjs";

export {
  BIDI_UNICODE_REGEX,
  evaluateBidiUnicode,
  evaluateContextBudgets,
  evaluateFunctionParams,
  evaluateInlineRunLines,
};

/** @typedef {import("../../shared/types.js").ResolvedFactoryConfig} ResolvedFactoryConfig */
/** @typedef {import("../../shared/types.js").StageReport} StageReport */

/**
 * Evaluate all `.factory.json` `checks.ratchets` rules.
 * - `bidiUnicode` ("error") and `contextBudgetsKb` are always blocking.
 * - `maxInlineRunLines` and `maxParams` use shrinking-ratchet semantics in `auto` mode when
 *   `baseFiles` is supplied (blocking on new/regressed violations, advisory on unchanged legacy ones).
 * @param {{
 *   readonly files: readonly { readonly path: string; readonly content: string }[];
 *   readonly baseFiles?: readonly { readonly path: string; readonly content: string }[];
 *   readonly ratchets?: Partial<ResolvedFactoryConfig["checks"]["ratchets"]>;
 *   readonly mode?: "auto" | "enforcing" | "advisory";
 *   readonly configPath?: string;
 * }} input
 */
export function evaluateFactoryRatchets(input) {
  const mode =
    input.mode === "enforcing" || input.mode === "advisory"
      ? input.mode
      : "auto";
  const configPath = input.configPath ?? DEFAULT_FACTORY_CONFIG_PATH;
  const ratchets = {
    maxInlineRunLines:
      input.ratchets?.maxInlineRunLines ?? DEFAULT_RATCHETS.maxInlineRunLines,
    maxParams: input.ratchets?.maxParams ?? DEFAULT_RATCHETS.maxParams,
    bidiUnicode: input.ratchets?.bidiUnicode ?? DEFAULT_RATCHETS.bidiUnicode,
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
  const paramFindings = evaluateFunctionParams(input.files, ratchets.maxParams);

  /** @type {{ readonly rule: string; readonly severity: "error" | "warning"; readonly file: string; readonly line?: number; readonly message: string }[]} */
  const blockingFindings = [];
  /** @type {{ readonly rule: string; readonly severity: "warning"; readonly file: string; readonly line?: number; readonly message: string }[]} */
  const advisoryFindings = [];

  for (const item of bidiFindings) {
    if (item.severity === "error" && mode !== "advisory") {
      blockingFindings.push(item);
    } else {
      advisoryFindings.push(
        Object.freeze({ ...item, severity: /** @type {const} */ ("warning") }),
      );
    }
  }
  for (const item of budgetFindings) {
    if (mode !== "advisory") {
      blockingFindings.push(item);
    } else {
      advisoryFindings.push(
        Object.freeze({ ...item, severity: /** @type {const} */ ("warning") }),
      );
    }
  }

  /**
   * @template {{ readonly file: string; readonly actual: number; readonly name?: string }} T
   * @param {readonly T[]} list
   */
  const groupByFile = (list) => {
    /** @type {Map<string, T[]>} */
    const grouped = new Map();
    for (const item of list) {
      const bucket = grouped.get(item.file) ?? [];
      bucket.push(item);
      grouped.set(item.file, bucket);
    }
    return grouped;
  };

  const hasBase = Array.isArray(input.baseFiles);
  const baseRunFindings = hasBase
    ? evaluateInlineRunLines(input.baseFiles ?? [], ratchets.maxInlineRunLines)
    : null;
  const baseParamFindings = hasBase
    ? evaluateFunctionParams(input.baseFiles ?? [], ratchets.maxParams)
    : null;

  /**
   * Compare head violations against base violations per file using measured sizes (sorted descending)
   * and per-function name ceilings so neither violation count nor existing violation size can grow.
   * @param {readonly { readonly rule: string; readonly file: string; readonly line: number; readonly actual: number; readonly name?: string; readonly message: string }[]} items
   * @param {readonly { readonly file: string; readonly actual: number; readonly name?: string }[] | null} baseItems
   */
  const classifyRatchetFindings = (items, baseItems) => {
    const baseByFile = baseItems ? groupByFile(baseItems) : null;
    const headByFile = groupByFile(items);
    for (const [file, headList] of headByFile.entries()) {
      const baseList = baseByFile?.get(file) ?? [];
      const baseSizes = baseList.map((b) => b.actual).sort((a, b) => b - a);
      /** @type {Map<string, number>} */
      const baseMaxByName = new Map();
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
        const isBlocking =
          mode === "enforcing" ||
          (mode === "auto" &&
            baseByFile !== null &&
            (grewBySlot || grewByName));
        if (isBlocking) {
          blockingFindings.push(
            Object.freeze({
              rule: item.rule,
              severity: "error",
              file: item.file,
              line: item.line,
              message: item.message,
            }),
          );
        } else {
          advisoryFindings.push(
            Object.freeze({
              rule: item.rule,
              severity: "warning",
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
  classifyRatchetFindings(paramFindings, baseParamFindings);

  const ok = blockingFindings.length === 0;
  /** @type {StageReport} */
  const report = Object.freeze({
    stageId: `factory-ratchets (${configPath})`,
    status: ok ? "pass" : "fail",
    summary: ok
      ? `0 blocking finding(s), ${String(advisoryFindings.length)} advisory warning(s)`
      : `${String(blockingFindings.length)} blocking ratchet violation(s)`,
    metrics: Object.freeze({
      filesScanned: input.files.length,
      blockingFindings: blockingFindings.length,
      advisoryFindings: advisoryFindings.length,
      mode,
    }),
    ...(blockingFindings.length > 0
      ? {
          findings: Object.freeze(
            blockingFindings.map((f) =>
              Object.freeze({
                severity: /** @type {const} */ ("error"),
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
    report,
    summaryMarkdown: renderStageStepSummary(report),
  });
}
