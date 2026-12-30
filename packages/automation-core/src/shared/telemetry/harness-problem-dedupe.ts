import { HARNESS_PROBLEM_CATEGORIES, type HarnessProblemEntry } from "#shared/kernel/index.ts";

import {
  describeHarnessProblem,
  formatHarnessProblemText,
  type HarnessProblemInput,
} from "./harness-problems.ts";

const FORMATTED_PREFIX_RE = new RegExp(
  String.raw`^\s*\[(?:${HARNESS_PROBLEM_CATEGORIES.join("|")})(?:/(?:[^[\]]|\[[^[\]]*\])*)?(?::silent)?\]\s*`,
  "iu",
);
const SILENT_SUFFIX_RE = /(?::silent)?\]$/u;
const UNSPECIFIED_ORIGIN = "[other";

const DETAIL_RANK = { plain: 0, unspecifiedObject: 1, formattedText: 2, structured: 3 } as const;

const normalizeText = (text: string): string => text.trim().replace(/\s+/gu, " ").toLowerCase();

interface ProblemIdentity {
  readonly origin: string;
  readonly summary: string;
  readonly rank: number;
}

function identifyProblem(entry: string | HarnessProblemInput): ProblemIdentity {
  const isText = typeof entry === "string";
  const text = formatHarnessProblemText(entry);
  const prefix = isText
    ? (FORMATTED_PREFIX_RE.exec(text)?.[0] ?? "")
    : text.slice(0, text.length - describeHarnessProblem(entry).length);
  const origin = normalizeText(prefix).replace(SILENT_SUFFIX_RE, "");
  const summary = text.slice(prefix.length);
  if (origin === "" || origin === UNSPECIFIED_ORIGIN) {
    return {
      origin: "",
      summary,
      rank: isText ? DETAIL_RANK.plain : DETAIL_RANK.unspecifiedObject,
    };
  }
  return { origin, summary, rank: isText ? DETAIL_RANK.formattedText : DETAIL_RANK.structured };
}

interface KeptProblem<T> {
  readonly entry: T;
  readonly origin: string;
  readonly rank: number;
}

export function deduplicateHarnessProblems<
  T extends string | HarnessProblemInput = HarnessProblemEntry,
>(entries: readonly T[], normalizeSummary = (text: string): string => text): readonly T[] {
  const kept: KeptProblem<T>[] = [];
  const slotsBySummary = new Map<string, number[]>();
  for (const entry of entries) {
    const { origin, summary, rank } = identifyProblem(entry);
    const key = normalizeText(normalizeSummary(summary));
    if (key === "") continue;
    const slots = slotsBySummary.get(key) ?? [];
    slotsBySummary.set(key, slots);
    const slot = slots.find((index) => {
      const keptOrigin = kept[index]?.origin;
      return origin === "" || keptOrigin === "" || keptOrigin === origin;
    });
    if (slot === undefined) {
      slots.push(kept.push({ entry, origin, rank }) - 1);
    } else if (rank > (kept[slot]?.rank ?? 0)) {
      kept[slot] = { entry, origin, rank };
    }
  }
  return Object.freeze(kept.map(({ entry }) => entry));
}
