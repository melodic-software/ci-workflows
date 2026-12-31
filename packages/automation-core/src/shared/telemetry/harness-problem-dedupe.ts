import { HARNESS_PROBLEM_CATEGORIES, type HarnessProblemEntry } from "#shared/kernel/index.ts";

import {
  describeHarnessProblem,
  type HarnessProblemInput,
  normalizeCategory,
  readSubject,
  scrubName,
} from "./harness-problems.ts";

const FORMATTED_PREFIX_RE = new RegExp(
  String.raw`^\s*\[(${HARNESS_PROBLEM_CATEGORIES.join("|")})(?:/((?:[^[\]]|\[[^[\]]*\])*?))?(:silent)?\]\s*`,
  "iu",
);
const UNSPECIFIED_CATEGORY = "other";

const normalizeText = (text: string): string => text.trim().replace(/\s+/gu, " ").toLowerCase();

interface ReportedProblem<T> {
  readonly entry: T;
  readonly order: number;
  readonly summary: string;
  readonly facts: readonly string[];
}

function readFields(entry: string | HarnessProblemInput): HarnessProblemInput {
  if (typeof entry !== "string") return entry;
  const [prefix = "", category, tool, silent] = FORMATTED_PREFIX_RE.exec(entry) ?? [];
  return {
    category,
    tool,
    silentFailure: silent !== undefined,
    summary: entry.slice(prefix.length),
  };
}

function readFacts(fields: HarnessProblemInput): readonly string[] {
  const category = normalizeCategory(fields.category);
  return [
    category === UNSPECIFIED_CATEGORY ? "" : category,
    normalizeText(scrubName(fields.tool)),
    normalizeText(readSubject(fields) ?? ""),
    fields.silentFailure === true ? "silent" : "",
  ];
}

const statesAll = (facts: readonly string[], others: readonly string[]): boolean =>
  others.every((fact, index) => fact === "" || fact === facts[index]);

function supersedes<T>(a: ReportedProblem<T>, b: ReportedProblem<T>): boolean {
  if (a.summary !== b.summary || !statesAll(a.facts, b.facts)) return false;
  if (!statesAll(b.facts, a.facts)) return true;
  if (typeof a.entry === typeof b.entry) return a.order < b.order;
  return typeof b.entry === "string";
}

export function deduplicateHarnessProblems<
  T extends string | HarnessProblemInput = HarnessProblemEntry,
>(entries: readonly T[], normalizeSummary = (text: string): string => text): readonly T[] {
  const problems = entries
    .map((entry, order): ReportedProblem<T> => {
      const fields = readFields(entry);
      const summary = normalizeText(normalizeSummary(describeHarnessProblem(fields)));
      return { entry, order, summary, facts: readFacts(fields) };
    })
    .filter(({ summary }) => summary !== "");
  return Object.freeze(
    problems
      .filter((problem) => !problems.some((other) => supersedes(other, problem)))
      .map(({ entry }) => entry),
  );
}
