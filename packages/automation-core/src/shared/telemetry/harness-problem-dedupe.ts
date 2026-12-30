import { HARNESS_PROBLEM_CATEGORIES, type HarnessProblemEntry } from "#shared/kernel/index.ts";

import {
  describeHarnessProblem,
  type HarnessProblemInput,
  normalizeCategory,
  readSubject,
  scrubName,
} from "./harness-problems.ts";

const FORMATTED_PREFIX_RE = new RegExp(
  String.raw`^\s*\[(${HARNESS_PROBLEM_CATEGORIES.join("|")})(?:/((?:[^[\]]|\[[^[\]]*\])*?))?(?::silent)?\]\s*`,
  "iu",
);
const UNSPECIFIED_CATEGORY = "other";

const normalizeText = (text: string): string => text.trim().replace(/\s+/gu, " ").toLowerCase();

interface ProblemIdentity {
  readonly category: string;
  readonly tool: string;
  readonly subject: string;
  readonly summary: string;
}

function identifyProblem(entry: string | HarnessProblemInput): ProblemIdentity {
  if (typeof entry !== "string") {
    return {
      category: normalizeCategory(entry.category),
      tool: normalizeText(scrubName(entry.tool)),
      subject: normalizeText(readSubject(entry) ?? ""),
      summary: describeHarnessProblem(entry),
    };
  }
  const [prefix = "", category = UNSPECIFIED_CATEGORY, tool = ""] =
    FORMATTED_PREFIX_RE.exec(entry) ?? [];
  return {
    category: normalizeText(category),
    tool: normalizeText(tool),
    subject: "",
    summary: entry.slice(prefix.length),
  };
}

const hasOrigin = ({ category, tool }: ProblemIdentity): boolean =>
  tool !== "" || category !== UNSPECIFIED_CATEGORY;

const agree = (a: string, b: string): boolean => a === "" || b === "" || a === b;

function isSameProblem(a: ProblemIdentity, b: ProblemIdentity): boolean {
  if (!agree(a.subject, b.subject)) return false;
  if (!hasOrigin(a) || !hasOrigin(b)) return true;
  return a.category === b.category && agree(a.tool, b.tool);
}

function rankDetail(entry: string | HarnessProblemInput, identity: ProblemIdentity): number {
  return (
    (identity.tool === "" ? 0 : 4) +
    (hasOrigin(identity) ? 2 : 0) +
    (typeof entry === "string" ? 0 : 1)
  );
}

interface KeptProblem<T> {
  readonly entry: T;
  readonly identity: ProblemIdentity;
  readonly rank: number;
}

export function deduplicateHarnessProblems<
  T extends string | HarnessProblemInput = HarnessProblemEntry,
>(entries: readonly T[], normalizeSummary = (text: string): string => text): readonly T[] {
  const kept: KeptProblem<T>[] = [];
  const slotsBySummary = new Map<string, number[]>();
  for (const entry of entries) {
    const identity = identifyProblem(entry);
    const key = normalizeText(normalizeSummary(identity.summary));
    if (key === "") continue;
    const rank = rankDetail(entry, identity);
    const slots = slotsBySummary.get(key) ?? [];
    slotsBySummary.set(key, slots);
    const slot = slots.find((index) => {
      const other = kept[index];
      return other !== undefined && isSameProblem(identity, other.identity);
    });
    if (slot === undefined) {
      slots.push(kept.push({ entry, identity, rank }) - 1);
    } else if (rank > (kept[slot]?.rank ?? 0)) {
      kept[slot] = { entry, identity, rank };
    }
  }
  return Object.freeze(kept.map(({ entry }) => entry));
}
