import { stripBiDiControlChars } from "#shared/presentation/index.ts";

import { replaceDisallowedControls } from "./ad-hoc-artifacts.ts";

export const MAX_EXCLUDE_PATHS = 50;
export const MAX_EXCLUDE_PATTERN_CHARS = 200;

function tokenizeExcludeInput(raw: string | readonly string[] | undefined): {
  readonly ok: boolean;
  readonly items: readonly unknown[];
  readonly error: string;
} {
  if (raw === undefined || raw === "") return { ok: true, items: [], error: "" };
  if (Array.isArray(raw)) return { ok: true, items: [...raw], error: "" };
  const trimmed = String(raw).trim();
  if (trimmed === "") return { ok: true, items: [], error: "" };
  if (!trimmed.startsWith("[")) {
    return { ok: true, items: trimmed.split(/[\r\n,]+/u), error: "" };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return Array.isArray(parsed)
      ? { ok: true, items: parsed, error: "" }
      : { ok: false, items: [], error: "exclude-paths JSON must be an array of strings" };
  } catch {
    return { ok: false, items: [], error: "exclude-paths JSON is malformed" };
  }
}

function validateExcludeEntry(item: unknown): {
  readonly ok: boolean;
  readonly value: string;
  readonly error: string;
} {
  if (typeof item !== "string") {
    return { ok: false, value: "", error: "exclude-paths entries must be strings" };
  }
  const cleaned = replaceDisallowedControls(stripBiDiControlChars(item), "")
    .trim()
    .replace(/^\.\//u, "");
  if (cleaned === "") return { ok: true, value: "", error: "" };
  if (cleaned.length > MAX_EXCLUDE_PATTERN_CHARS) {
    return {
      ok: false,
      value: "",
      error: `exclude-paths entry exceeds ${MAX_EXCLUDE_PATTERN_CHARS} characters`,
    };
  }
  const unsafe =
    cleaned.startsWith("/") ||
    cleaned.startsWith("!") ||
    cleaned.includes("\\") ||
    /[{}[\]]/u.test(cleaned) ||
    cleaned.split("/").some((segment) => segment === "..");
  if (unsafe) {
    return {
      ok: false,
      value: "",
      error: `exclude-paths entry must be a safe relative glob (${cleaned})`,
    };
  }
  return { ok: true, value: cleaned, error: "" };
}

export function parseExcludePaths(raw: string | readonly string[] | undefined): {
  readonly ok: boolean;
  readonly paths: readonly string[];
  readonly error: string;
} {
  const tokenized = tokenizeExcludeInput(raw);
  if (!tokenized.ok) return { ok: false, paths: [], error: tokenized.error };
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of tokenized.items) {
    const validated = validateExcludeEntry(item);
    if (!validated.ok) return { ok: false, paths: [], error: validated.error };
    if (validated.value === "" || seen.has(validated.value)) continue;
    seen.add(validated.value);
    normalized.push(validated.value);
    if (normalized.length > MAX_EXCLUDE_PATHS) {
      return {
        ok: false,
        paths: [],
        error: `exclude-paths exceeds maximum of ${MAX_EXCLUDE_PATHS} patterns`,
      };
    }
  }
  return { ok: true, paths: normalized, error: "" };
}
