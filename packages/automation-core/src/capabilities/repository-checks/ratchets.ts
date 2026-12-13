/**
 * Pure-TS aggregator for policy ratchets (`checks.ratchets`).
 * Enforces monotonic context budgets, inline run/script limits, parameter ceilings,
 * deep parent traversal limits, can't-fail test guards, BiDi/UTF-8 validation, and
 * diff-scoped surviving-mutant reporting (with zero numeric percentage kill-rate gate).
 * Zero filesystem, process, or network imports.
 */

import { DEFAULT_CONFIG_PATH } from "#shared/configuration/index.ts";
import type {
  ResolvedAutomationConfig,
  StageReport,
} from "#shared/kernel/index.ts";
import { renderStageStepSummary } from "#shared/presentation/index.ts";

import type { BidiFinding } from "./bidi-unicode.ts";
import { evaluateCantFailTests } from "./cant-fail-scanner.ts";
import {
  type DiffMutationReport,
  evaluateDeepParentTraversals,
  evaluateDiffMutationReport,
  evaluateInlineScriptLines,
  type MutationReportInput,
} from "./quality-ratchets.ts";
import {
  type ContextBudgetFinding,
  DEFAULT_RATCHETS,
  evaluateBidiUnicode,
  evaluateContextBudgets,
  evaluateFunctionParams,
  evaluateInlineRunLines,
  type FileContentInput,
} from "./ratchet-scanners.ts";

export {
  DEFAULT_RATCHETS,
  evaluateBidiUnicode,
  evaluateCantFailTests,
  evaluateContextBudgets,
  evaluateDeepParentTraversals,
  evaluateDiffMutationReport,
  evaluateFunctionParams,
  evaluateInlineRunLines,
  evaluateInlineScriptLines,
};

export interface RatchetViolationFinding {
  readonly rule: string;
  readonly severity: "error" | "warning";
  readonly file: string;
  readonly line?: number;
  readonly message: string;
}

export interface PolicyRatchetConfigInput {
  readonly maxInlineRunLines?: number;
  readonly maxInlineScriptLines?: number;
  readonly maxParams?: number;
  readonly bidiUnicode?: "off" | "warn" | "error";
  readonly noDeepParentTraversal?: "off" | "warn" | "error";
  readonly cantFailTests?: "off" | "warn" | "error";
  readonly contextBudgetsKb?: Readonly<Record<string, number>>;
}

export interface EvaluatePolicyRatchetsInput {
  readonly files: readonly FileContentInput[];
  readonly baseFiles?: readonly FileContentInput[];
  readonly changedFiles?: readonly string[];
  readonly gitBinaryPaths?: ReadonlySet<string>;
  readonly mutationReport?: MutationReportInput | null;
  readonly ratchets?:
    | Partial<ResolvedAutomationConfig["checks"]["ratchets"]>
    | PolicyRatchetConfigInput;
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

type RatchetBucket = {
  readonly blockingFindings: RatchetViolationFinding[];
  readonly advisoryFindings: (RatchetViolationFinding & {
    readonly severity: "warning";
  })[];
};

function groupFindingsByFile<
  T extends {
    readonly file: string;
    readonly actual: number;
    readonly name?: string;
  },
>(list: readonly T[]): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const item of list) {
    const bucket = grouped.get(item.file) ?? [];
    bucket.push(item);
    grouped.set(item.file, bucket);
  }
  return grouped;
}

function buildBaseMaxByName(
  baseList: readonly { readonly actual: number; readonly name?: string }[],
): Map<string, number> {
  const maxByName = new Map<string, number>();
  for (const item of baseList) {
    if (item.name === undefined) continue;
    const prev = maxByName.get(item.name) ?? 0;
    if (item.actual > prev) maxByName.set(item.name, item.actual);
  }
  return maxByName;
}

interface MonotonicFindingItem {
  readonly rule: string;
  readonly file: string;
  readonly line: number;
  readonly actual: number;
  readonly name?: string;
  readonly severity?: "error" | "warning";
  readonly message: string;
}

function classifySingleHeadItem(params: {
  readonly item: MonotonicFindingItem;
  readonly baseSlotSize: number;
  readonly baseMaxByName: ReadonlyMap<string, number>;
  readonly hasBase: boolean;
  readonly mode: "auto" | "enforcing" | "advisory";
  readonly buckets: RatchetBucket;
}): void {
  const { item } = params;
  const grewBySlot = item.actual > params.baseSlotSize;
  const baseNamed =
    item.name === undefined ? undefined : params.baseMaxByName.get(item.name);
  const grewByName = baseNamed !== undefined && item.actual > baseNamed;
  const isBlocking =
    item.severity !== "warning" &&
    (params.mode === "enforcing" ||
      (params.mode === "auto" && params.hasBase && (grewBySlot || grewByName)));
  const entry = {
    rule: item.rule,
    file: item.file,
    line: item.line,
    message: item.message,
  };
  if (isBlocking) {
    params.buckets.blockingFindings.push(
      Object.freeze({ ...entry, severity: "error" as const }),
    );
  } else {
    params.buckets.advisoryFindings.push(
      Object.freeze({ ...entry, severity: "warning" as const }),
    );
  }
}

function classifyMonotonicFindings(params: {
  readonly items: readonly MonotonicFindingItem[];
  readonly baseItems:
    | readonly {
        readonly file: string;
        readonly actual: number;
        readonly name?: string;
      }[]
    | null;
  readonly mode: "auto" | "enforcing" | "advisory";
  readonly buckets: RatchetBucket;
}): void {
  const baseByFile = params.baseItems
    ? groupFindingsByFile(params.baseItems)
    : null;
  const headByFile = groupFindingsByFile(params.items);
  for (const [file, headList] of headByFile.entries()) {
    const baseList = baseByFile?.get(file) ?? [];
    const baseSizes = baseList.map((b) => b.actual).sort((a, b) => b - a);
    const baseMaxByName = buildBaseMaxByName(baseList);
    const rankedHead = [...headList].sort((a, b) => b.actual - a.actual);
    for (let idx = 0; idx < rankedHead.length; idx += 1) {
      const item = rankedHead[idx];
      if (!item) continue;
      classifySingleHeadItem({
        item,
        baseSlotSize: baseSizes[idx] ?? 0,
        baseMaxByName,
        hasBase: baseByFile !== null,
        mode: params.mode,
        buckets: params.buckets,
      });
    }
  }
}

function classifyDirectFindings(params: {
  readonly bidiFindings: readonly BidiFinding[];
  readonly budgetFindings: readonly ContextBudgetFinding[];
  readonly baseBudgetBytesByFile: ReadonlyMap<string, number> | null;
  readonly mode: "auto" | "enforcing" | "advisory";
  readonly buckets: RatchetBucket;
}): void {
  for (const item of params.bidiFindings) {
    if (item.severity === "error" && params.mode !== "advisory") {
      params.buckets.blockingFindings.push(item);
    } else {
      params.buckets.advisoryFindings.push(
        Object.freeze({ ...item, severity: "warning" as const }),
      );
    }
  }
  for (const item of params.budgetFindings) {
    const baseBytes = params.baseBudgetBytesByFile?.get(item.file) ?? 0;
    const isBlocking =
      params.mode === "enforcing" ||
      (params.mode === "auto" &&
        params.baseBudgetBytesByFile !== null &&
        item.actualBytes > baseBytes);
    if (isBlocking) {
      params.buckets.blockingFindings.push(item);
    } else {
      params.buckets.advisoryFindings.push(
        Object.freeze({ ...item, severity: "warning" as const }),
      );
    }
  }
}

function resolveRatchetSettings(
  overrides: EvaluatePolicyRatchetsInput["ratchets"],
) {
  return {
    maxInlineRunLines:
      overrides?.maxInlineRunLines ?? DEFAULT_RATCHETS.maxInlineRunLines,
    maxInlineScriptLines:
      overrides?.maxInlineScriptLines ?? DEFAULT_RATCHETS.maxInlineScriptLines,
    maxParams: overrides?.maxParams ?? DEFAULT_RATCHETS.maxParams,
    bidiUnicode: overrides?.bidiUnicode ?? DEFAULT_RATCHETS.bidiUnicode,
    noDeepParentTraversal:
      overrides?.noDeepParentTraversal ??
      DEFAULT_RATCHETS.noDeepParentTraversal,
    cantFailTests: overrides?.cantFailTests ?? DEFAULT_RATCHETS.cantFailTests,
    contextBudgetsKb:
      overrides?.contextBudgetsKb ?? DEFAULT_RATCHETS.contextBudgetsKb,
  };
}

function collectMonotonicEvaluationPairs(
  files: readonly FileContentInput[],
  baseFiles: readonly FileContentInput[] | null,
  ratchets: ReturnType<typeof resolveRatchetSettings>,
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
  ] as const;
}

/**
 * Evaluate all `automation.json` `checks.ratchets` rules with monotonic baseline comparison.
 */
export function evaluatePolicyRatchets(
  input: EvaluatePolicyRatchetsInput,
): PolicyRatchetsResult {
  const mode: "auto" | "enforcing" | "advisory" =
    input.mode === "enforcing" || input.mode === "advisory"
      ? input.mode
      : "auto";
  const configPath = input.configPath ?? DEFAULT_CONFIG_PATH;
  const ratchets = resolveRatchetSettings(input.ratchets);
  const mutationReport = evaluateDiffMutationReport({
    ...(input.mutationReport === undefined
      ? {}
      : { mutationReport: input.mutationReport }),
    ...(input.changedFiles === undefined
      ? {}
      : { changedFiles: input.changedFiles }),
  });

  const buckets: RatchetBucket = {
    blockingFindings: [],
    advisoryFindings: [],
  };
  const baseFiles = Array.isArray(input.baseFiles) ? input.baseFiles : null;
  const baseBudgetBytesByFile = baseFiles
    ? new Map(
        evaluateContextBudgets(baseFiles, ratchets.contextBudgetsKb).map(
          (item) => [item.file, item.actualBytes],
        ),
      )
    : null;

  classifyDirectFindings({
    bidiFindings: evaluateBidiUnicode(
      input.files,
      ratchets.bidiUnicode,
      input.gitBinaryPaths,
    ),
    budgetFindings: evaluateContextBudgets(
      input.files,
      ratchets.contextBudgetsKb,
    ),
    baseBudgetBytesByFile,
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

  const ok = buckets.blockingFindings.length === 0;
  const report: StageReport = Object.freeze({
    stageId: `policy-ratchets (${configPath})`,
    status: ok ? ("pass" as const) : ("fail" as const),
    summary: ok
      ? `0 blocking finding(s), ${String(buckets.advisoryFindings.length)} advisory warning(s)`
      : `${String(buckets.blockingFindings.length)} blocking ratchet violation(s)`,
    metrics: Object.freeze({
      filesScanned: input.files.length,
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

  return Object.freeze({
    ok,
    mode,
    blockingFindings: Object.freeze(buckets.blockingFindings),
    advisoryFindings: Object.freeze(buckets.advisoryFindings),
    mutationReport,
    report,
    summaryMarkdown: renderStageStepSummary(report),
  });
}
