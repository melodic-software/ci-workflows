import { HARNESS_PROBLEM_CATEGORIES, type HarnessProblemEntry } from "#shared/kernel/index.ts";

import type { HarnessProblemInput } from "./harness-problems.ts";

const FORMATTED_PREFIX_RE = new RegExp(
  String.raw`^\s*\[(?:${HARNESS_PROBLEM_CATEGORIES.join("|")})(?:/(?:[^[\]]|\[[^[\]]*\])*)?(?::silent)?\]\s*`,
  "iu",
);

function detailRank(entry: string | HarnessProblemInput): number {
  if (typeof entry !== "string") return 2;
  return FORMATTED_PREFIX_RE.test(entry) ? 1 : 0;
}

function problemDedupeKey(
  entry: string | HarnessProblemInput,
  normalizeSummary: (text: string) => string,
): string {
  const summary =
    typeof entry === "string" ? entry.replace(FORMATTED_PREFIX_RE, "") : entry.summary;
  return normalizeSummary(summary).trim().replace(/\s+/gu, " ").toLowerCase();
}

export function deduplicateHarnessProblems<
  T extends string | HarnessProblemInput = HarnessProblemEntry,
>(entries: readonly T[], normalizeSummary = (text: string): string => text): readonly T[] {
  const uniqueByKey = new Map<string, T>();
  for (const entry of entries) {
    const key = problemDedupeKey(entry, normalizeSummary);
    if (key === "") continue;
    const existing = uniqueByKey.get(key);
    if (existing === undefined || detailRank(entry) > detailRank(existing)) {
      uniqueByKey.set(key, entry);
    }
  }
  return Object.freeze([...uniqueByKey.values()]);
}
