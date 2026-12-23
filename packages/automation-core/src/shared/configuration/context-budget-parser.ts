import type { ExactContextBudget } from "#shared/kernel/index.ts";
import { DEFAULT_RATCHETS_FROM_POLICY } from "./defaults.ts";
import type { Rejection } from "./types.ts";
import { isPlainObject, readOptionalPositiveInt } from "./validators.ts";

function parseExactContextBudgetEntry(
  key: string,
  entry: unknown,
  rejections: Rejection[],
): ExactContextBudget | null {
  const basePath = `checks.ratchets.contextBudgets.${key}`;
  if (!isPlainObject(entry)) {
    rejections.push({
      path: basePath,
      message: "Expected object with positive integer maxBytes and/or maxLines",
      code: "invalid-object",
    });
    return null;
  }
  const unknownKeys = Object.keys(entry).filter(
    (k) => k !== "maxBytes" && k !== "maxLines",
  );
  for (const unknownKey of unknownKeys) {
    rejections.push({
      path: `${basePath}.${unknownKey}`,
      message: "Unknown context budget property",
      code: "unknown-property",
    });
  }
  const maxBytes = readOptionalPositiveInt(
    entry,
    "maxBytes",
    basePath,
    rejections,
    1,
  );
  const maxLines = readOptionalPositiveInt(
    entry,
    "maxLines",
    basePath,
    rejections,
    1,
  );
  if (
    maxBytes === undefined &&
    maxLines === undefined &&
    unknownKeys.length === 0 &&
    !("maxBytes" in entry) &&
    !("maxLines" in entry)
  ) {
    rejections.push({
      path: basePath,
      message: "Expected at least one of maxBytes or maxLines",
      code: "invalid-object",
    });
    return null;
  }
  return {
    ...(maxBytes === undefined ? {} : { maxBytes }),
    ...(maxLines === undefined ? {} : { maxLines }),
  };
}

/**
 * Parse `checks.ratchets.contextBudgets` exact byte/line limits.
 */
export function parseContextBudgets(
  raw: unknown,
  rejections: Rejection[],
): Readonly<Record<string, ExactContextBudget>> {
  if (raw === undefined) return DEFAULT_RATCHETS_FROM_POLICY.contextBudgets;
  if (!isPlainObject(raw)) {
    rejections.push({
      path: "checks.ratchets.contextBudgets",
      message: "Expected object mapping paths to exact byte/line budgets",
      code: "invalid-object",
    });
    return {};
  }
  const parsed: Record<string, ExactContextBudget> = {};
  for (const [key, entry] of Object.entries(raw)) {
    const budget = parseExactContextBudgetEntry(key, entry, rejections);
    if (budget !== null) parsed[key] = budget;
  }
  return parsed;
}
