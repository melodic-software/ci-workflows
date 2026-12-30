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

function readFields(entry: string | HarnessProblemInput): HarnessProblemInput {
  if (typeof entry !== "string") return entry;
  const [prefix = "", category, tool] = FORMATTED_PREFIX_RE.exec(entry) ?? [];
  return { category, tool, summary: entry.slice(prefix.length) };
}

function identifyProblem(entry: string | HarnessProblemInput): ProblemIdentity {
  const fields = readFields(entry);
  return {
    category: normalizeCategory(fields.category),
    tool: normalizeText(scrubName(fields.tool)),
    subject: normalizeText(readSubject(fields) ?? ""),
    summary: describeHarnessProblem(fields),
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

interface KeptProblem<T> {
  readonly entry: T;
  readonly identity: ProblemIdentity;
  readonly detail: number;
}

function inspect<T extends string | HarnessProblemInput>(entry: T): KeptProblem<T> {
  const identity = identifyProblem(entry);
  const detail =
    (identity.tool === "" ? 0 : 4) +
    (hasOrigin(identity) ? 2 : 0) +
    (typeof entry === "string" ? 0 : 1);
  return { entry, identity, detail };
}

function combine<T extends string | HarnessProblemInput>(
  a: KeptProblem<T>,
  b: KeptProblem<T>,
): KeptProblem<T> {
  const [base, other] = b.detail > a.detail ? [b, a] : [a, b];
  if (typeof base.entry === "string" && typeof other.entry === "string") return base;
  const known = Object.entries(readFields(base.entry)).filter(([, value]) => (value ?? "") !== "");
  return inspect({ ...readFields(other.entry), ...Object.fromEntries(known) } as T);
}

export function deduplicateHarnessProblems<
  T extends string | HarnessProblemInput = HarnessProblemEntry,
>(entries: readonly T[], normalizeSummary = (text: string): string => text): readonly T[] {
  const kept: KeptProblem<T>[] = [];
  const slotsBySummary = new Map<string, number[]>();
  for (const entry of entries) {
    const problem = inspect(entry);
    const key = normalizeText(normalizeSummary(problem.identity.summary));
    if (key === "") continue;
    const slots = slotsBySummary.get(key) ?? [];
    slotsBySummary.set(key, slots);
    const slot = slots.find((index) => {
      const other = kept[index];
      return other !== undefined && isSameProblem(problem.identity, other.identity);
    });
    const same = slot === undefined ? undefined : kept[slot];
    if (slot === undefined || same === undefined) {
      slots.push(kept.push(problem) - 1);
    } else {
      kept[slot] = combine(same, problem);
    }
  }
  return Object.freeze(kept.map(({ entry }) => entry));
}
