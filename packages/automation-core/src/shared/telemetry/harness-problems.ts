import { redactSensitiveTokens, redactShortAndSensitiveTokens } from "#shared/runtime/index.ts";

const MAX_HARNESS_PROBLEMS = 10;
const MAX_HARNESS_PROBLEM_LEN = 300;
export const MAX_TELEMETRY_HARNESS_PROBLEMS = 5;
export const MAX_TELEMETRY_HARNESS_PROBLEM_LEN = 200;

const INVISIBLE_MARK = "\uFEFF";
const SPLIT_TOKEN_RE = /\[REDACTED\][^\s@"'\\[]*(?:\uFEFF[^\s@"'\\]+)+/gu;
const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/(?:[^\s"'`<>()[\]]|\[REDACTED\]|\[[0-9a-fA-F:]+\])+/giu;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gu;
const WIN_DRIVE_PATH_RE =
  /\b[A-Za-z]:(?:\\+(?:[^\s"'`<>|\\/:]+(?: [^\s"'`<>|\\/:]+){0,3}\\+)*[^\s"'`<>|)]+|\/[^\s"'`<>|)]+)/gu;
const UNC_PATH_RE = /(?:^|(?<=[\s"'`(=]))\\\\[^\s"'`<>|)]+/gu;
const POSIX_ABS_PATH_RE =
  /(?:(?<=^|[\s"'`(=,:;[{<>|])|(?<=(?:^|[\s"'`(=,:;[{<>|])-[A-Za-z]))\/[A-Za-z0-9._~<>+-]+\/[^\s"'`,;:|)]+/gu;
const INTERNAL_HOST_RE =
  /\b(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+(?:local|internal|corp|lan)(?::\d{1,5})?(?![\w-]|\.\w)/giu;
const IPV4_RE =
  /(?<![\w.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?::\d{1,5})?(?!\w|\.\d)/gu;
const IPV6_BRACKET_RE = /\[(?=[^\]]*:[^\]]*:)[0-9a-fA-F:]{2,39}\](?::\d{1,5})?/gu;
const IPV6_BARE_RE =
  /(?<![\w:])(?:(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){1,7}:(?:[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4}){0,5})?|:(?::[0-9a-fA-F]{1,4}){1,7}|::)(?![\w:])/gu;

const ALLOWED_PUBLIC_URL_HOSTS: ReadonlySet<string> = new Set([
  "github.com",
  "api.github.com",
  "docs.github.com",
  "registry.npmjs.org",
]);

function stripControlCharacters(text: string): string {
  let out = "";
  for (let idx = 0; idx < text.length; idx += 1) {
    const code = text.charCodeAt(idx);
    const isControl = (code >= 0 && code <= 31) || code === 127;
    out += isControl ? " " : (text[idx] ?? "");
  }
  return out;
}

function scrubUrls(text: string): { readonly text: string; readonly preserved: readonly string[] } {
  const preserved: string[] = [];
  const replaced = text.replace(URL_RE, (match) => {
    try {
      const parsed = new URL(match);
      if (
        parsed.protocol === "https:" &&
        parsed.username === "" &&
        parsed.password === "" &&
        parsed.port === "" &&
        ALLOWED_PUBLIC_URL_HOSTS.has(parsed.hostname.toLowerCase())
      ) {
        const cleanUrl = `${parsed.origin}${parsed.pathname}`;
        const slot = `\uE000URL_${preserved.length}\uE001`;
        preserved.push(cleanUrl);
        return slot;
      }
    } catch {}
    return "[REDACTED_URL]";
  });
  return { text: replaced, preserved };
}

function restorePreservedUrls(text: string, preserved: readonly string[]): string {
  let restored = text;
  for (let idx = 0; idx < preserved.length; idx += 1) {
    restored = restored.replaceAll(`\uE000URL_${idx}\uE001`, preserved[idx] ?? "");
  }
  return restored;
}

function scrubPrivateTelemetryDetails(text: string): string {
  const { text: urlScrubbed, preserved } = scrubUrls(text);
  const scrubbed = urlScrubbed
    .replace(EMAIL_RE, "[REDACTED_EMAIL]")
    .replace(WIN_DRIVE_PATH_RE, "[REDACTED_PATH]")
    .replace(UNC_PATH_RE, "[REDACTED_PATH]")
    .replace(IPV6_BRACKET_RE, "[REDACTED_IP]")
    .replace(IPV4_RE, "[REDACTED_IP]")
    .replace(IPV6_BARE_RE, "[REDACTED_IP]")
    .replace(POSIX_ABS_PATH_RE, "[REDACTED_PATH]")
    .replace(INTERNAL_HOST_RE, "[REDACTED_HOST]");
  return restorePreservedUrls(scrubbed, preserved);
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
    const cleaned = scrubPrivateTelemetryDetails(base)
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
