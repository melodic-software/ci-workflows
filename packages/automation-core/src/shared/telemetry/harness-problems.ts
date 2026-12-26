import { redactSensitiveTokens, redactShortAndSensitiveTokens } from "#shared/runtime/index.ts";

const MAX_HARNESS_PROBLEMS = 10;
const MAX_HARNESS_PROBLEM_LEN = 300;
export const MAX_TELEMETRY_HARNESS_PROBLEMS = 5;
export const MAX_TELEMETRY_HARNESS_PROBLEM_LEN = 200;

const INVISIBLE_MARK = "\uFEFF";
const SPLIT_TOKEN_RE = /\[REDACTED\][^\s@"'\\[]*(?:\uFEFF[^\s@"'\\]+)+/gu;
const MACHINE_PATH_RE =
  /(?:\/(?:home|Users)\/[^\s"'`,;:|)]+|\/mnt\/[a-zA-Z]\/Users\/[^\s"'`,;:|)]+|[A-Za-z]:\\Users\\[^\s"'`,;:|)]+|\/(?:runner|home\/runner)\/_work\/[^\s"'`,;:|)]+)/gu;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gu;

function stripControlCharacters(text: string): string {
  let out = "";
  for (let idx = 0; idx < text.length; idx += 1) {
    const code = text.charCodeAt(idx);
    const isControl = (code >= 0 && code <= 31) || code === 127;
    out += isControl ? " " : (text[idx] ?? "");
  }
  return out;
}

export function sanitizeHarnessProblems(
  problems: readonly string[] | undefined,
): readonly string[] | undefined {
  if (problems === undefined || problems.length === 0) {
    return undefined;
  }
  const sanitized: string[] = [];
  for (const raw of problems) {
    const cleaned = redactSensitiveTokens(stripControlCharacters(raw)).trim();
    if (cleaned !== "") {
      sanitized.push(cleaned.slice(0, MAX_HARNESS_PROBLEM_LEN));
    }
    if (sanitized.length >= MAX_HARNESS_PROBLEMS) {
      break;
    }
  }
  return sanitized.length > 0 ? Object.freeze(sanitized) : undefined;
}

export function sanitizeHarnessProblemLine(
  item: string,
  maxChars = MAX_HARNESS_PROBLEM_LEN,
): string {
  const marked = item
    .replace(/[\p{Cf}\p{Variation_Selector}]+/gu, INVISIBLE_MARK)
    .replace(/\p{Cc}/gu, " ");
  const joined = redactShortAndSensitiveTokens(marked)
    .replace(SPLIT_TOKEN_RE, "[REDACTED]")
    .replaceAll(INVISIBLE_MARK, "");
  return redactShortAndSensitiveTokens(joined)
    .replace(/(?<=\w)\[REDACTED\]/gu, " [REDACTED]")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, maxChars);
}

export function sanitizeTelemetryHarnessProblems(
  problems: readonly string[] | undefined,
): readonly string[] | undefined {
  if (problems === undefined || problems.length === 0) {
    return undefined;
  }
  const seen = new Set<string>();
  const sanitized: string[] = [];
  for (const raw of problems) {
    if (typeof raw !== "string") continue;
    const base = sanitizeHarnessProblemLine(raw, Number.MAX_SAFE_INTEGER);
    const cleaned = base
      .replace(MACHINE_PATH_RE, "[REDACTED_PATH]")
      .replace(EMAIL_RE, "[REDACTED_EMAIL]")
      .replace(/\s+/gu, " ")
      .trim()
      .slice(0, MAX_TELEMETRY_HARNESS_PROBLEM_LEN);
    if (cleaned !== "" && !seen.has(cleaned)) {
      seen.add(cleaned);
      sanitized.push(cleaned);
      if (sanitized.length >= MAX_TELEMETRY_HARNESS_PROBLEMS) {
        break;
      }
    }
  }
  return sanitized.length > 0 ? Object.freeze(sanitized) : undefined;
}
