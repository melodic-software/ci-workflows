/**
 * Pure-JS aggregator for `.factory.json` `checks.ratchets` evaluation.
 * Zero filesystem, process, or network imports.
 */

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
  const configPath = input.configPath ?? ".factory.json";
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

  /** @param {readonly { readonly file: string }[]} list */
  const countByFile = (list) => {
    /** @type {Map<string, number>} */
    const counts = new Map();
    for (const item of list) {
      counts.set(item.file, (counts.get(item.file) ?? 0) + 1);
    }
    return counts;
  };

  const hasBase = Array.isArray(input.baseFiles);
  const baseRunCounts = hasBase
    ? countByFile(
        evaluateInlineRunLines(
          input.baseFiles ?? [],
          ratchets.maxInlineRunLines,
        ),
      )
    : null;
  const baseParamCounts = hasBase
    ? countByFile(
        evaluateFunctionParams(input.baseFiles ?? [], ratchets.maxParams),
      )
    : null;

  /**
   * @param {readonly { readonly rule: string; readonly file: string; readonly line: number; readonly message: string }[]} items
   * @param {Map<string, number> | null} baseCounts
   */
  const classifyRatchetFindings = (items, baseCounts) => {
    const headCounts = countByFile(items);
    for (const item of items) {
      const baseCount = baseCounts?.get(item.file) ?? 0;
      const headCount = headCounts.get(item.file) ?? 0;
      const isBlocking =
        mode === "enforcing" ||
        (mode === "auto" && baseCounts !== null && headCount > baseCount);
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
  };

  classifyRatchetFindings(runFindings, baseRunCounts);
  classifyRatchetFindings(paramFindings, baseParamCounts);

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
