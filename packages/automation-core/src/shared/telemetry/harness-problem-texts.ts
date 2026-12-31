import { formatHarnessProblemText, isHarnessProblemInput } from "./harness-problems.ts";

export function harnessProblemTexts(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item) => typeof item === "string" || isHarnessProblemInput(item))
    .map(formatHarnessProblemText)
    .filter((text) => text.trim() !== "");
}
