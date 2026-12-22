/**
 * Monotonic baseline classification helpers for `policy-ratchets.ts`.
 * Zero filesystem, process, or network imports.
 */

import type { BidiFinding } from "./bidi-unicode.ts";
import type { ContextBudgetFinding } from "./ratchet-scanners.ts";

export interface RatchetViolationFinding {
  readonly rule: string;
  readonly severity: "error" | "warning";
  readonly file: string;
  readonly line?: number;
  readonly message: string;
}

export interface RatchetBucket {
  readonly blockingFindings: RatchetViolationFinding[];
  readonly advisoryFindings: (RatchetViolationFinding & {
    readonly severity: "warning";
  })[];
}

export interface MonotonicFindingItem {
  readonly rule: string;
  readonly file: string;
  readonly line: number;
  readonly actual: number;
  readonly name?: string;
  readonly severity?: "error" | "warning";
  readonly message: string;
}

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
    return;
  }
  params.buckets.advisoryFindings.push(
    Object.freeze({ ...entry, severity: "warning" as const }),
  );
}

/** Compare head violations against base-branch per-file and per-symbol baselines. */
export function classifyMonotonicFindings(params: {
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

export interface BaseBudgetUsage {
  readonly bytes: number;
  readonly lines: number;
}

function budgetFindingGrew(
  item: ContextBudgetFinding,
  base: BaseBudgetUsage | undefined,
): boolean {
  if (typeof item.maxLines === "number") {
    return (item.actualLines ?? 0) > (base?.lines ?? 0);
  }
  return item.actualBytes > (base?.bytes ?? 0);
}

/** Partition BiDi/UTF-8 and context budget findings into blocking or advisory buckets. */
export function classifyDirectFindings(params: {
  readonly bidiFindings: readonly BidiFinding[];
  readonly budgetFindings: readonly ContextBudgetFinding[];
  readonly baseBudgetByFile: ReadonlyMap<string, BaseBudgetUsage> | null;
  readonly mode: "auto" | "enforcing" | "advisory";
  readonly buckets: RatchetBucket;
}): void {
  for (const item of params.bidiFindings) {
    if (item.severity === "error" && params.mode !== "advisory") {
      params.buckets.blockingFindings.push(item);
      continue;
    }
    params.buckets.advisoryFindings.push(
      Object.freeze({ ...item, severity: "warning" as const }),
    );
  }
  for (const item of params.budgetFindings) {
    const base = params.baseBudgetByFile?.get(item.file);
    const isBlocking =
      params.mode === "enforcing" ||
      (params.mode === "auto" &&
        params.baseBudgetByFile !== null &&
        budgetFindingGrew(item, base));
    if (isBlocking) {
      params.buckets.blockingFindings.push(item);
      continue;
    }
    params.buckets.advisoryFindings.push(
      Object.freeze({ ...item, severity: "warning" as const }),
    );
  }
}
