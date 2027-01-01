import fs from "node:fs";
import path from "node:path";

import {
  HARNESS_PROBLEM_CATEGORIES,
  type HarnessProblemCategory,
  type HarnessProblemEntry,
  type HarnessProblemV1,
} from "#shared/kernel/index.ts";
import { disclosesSecurityFinding } from "#shared/presentation/index.ts";
import { redactSensitiveTokens, redactShortAndSensitiveTokens } from "#shared/runtime/index.ts";

import { affectedName, withSubject } from "./harness-problem-fingerprint.ts";

const MAX_HARNESS_PROBLEMS = 10;
const MAX_HARNESS_PROBLEM_LEN = 300;
const MAX_SHORT_META_LEN = 80;
const MAX_SINK_BYTES = 64 * 1024;
export const MAX_ENVIRONMENT_PROBLEM_CHARS = 700;
export const MAX_TELEMETRY_HARNESS_PROBLEMS = 5;
export const MAX_TELEMETRY_HARNESS_PROBLEM_LEN = 200;
export const HARNESS_PROBLEMS_SINK_RELATIVE_PATH = ".automation-context/harness-problems.jsonl";

const VALID_CATEGORIES: ReadonlySet<string> = new Set(HARNESS_PROBLEM_CATEGORIES);
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;

const INVISIBLE_RE = /[\p{Cf}\p{Variation_Selector}]+/gu;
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

export function normalizeCategory(raw: unknown): HarnessProblemCategory {
  if (typeof raw === "string") {
    const cleaned = raw.trim().toLowerCase();
    if (VALID_CATEGORIES.has(cleaned)) {
      return cleaned as HarnessProblemCategory;
    }
  }
  return "other";
}

export function scrubName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const visible = stripControlCharacters(raw).replace(INVISIBLE_RE, "");
  return scrubPrivateTelemetryDetails(redactSensitiveTokens(visible));
}

function sanitizeShortMeta(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = redactSensitiveTokens(stripControlCharacters(raw))
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, MAX_SHORT_META_LEN);
  return cleaned === "" ? undefined : cleaned;
}

export function readSubject({ tool, subject, summary }: HarnessProblemInput): string | undefined {
  if (typeof subject !== "string") return undefined;
  if (disclosesSecurityFinding(`${tool ?? ""} ${subject} ${summary}`)) return undefined;
  return sanitizeShortMeta(scrubName(affectedName(scrubName(subject))));
}

export type HarnessProblemInput = { readonly summary: string } & {
  readonly [K in Exclude<keyof HarnessProblemV1, "summary">]?: unknown;
};

export function isHarnessProblemInput(value: unknown): value is HarnessProblemInput {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const { summary } = value as Record<string, unknown>;
  return typeof summary === "string" && summary.trim() !== "";
}

export function sanitizeHarnessProblemV1(entry: HarnessProblemInput): HarnessProblemV1 | null {
  const summary = redactSensitiveTokens(stripControlCharacters(entry.summary))
    .trim()
    .slice(0, MAX_HARNESS_PROBLEM_LEN);
  if (summary === "") {
    return null;
  }
  const tool = sanitizeShortMeta(scrubName(entry.tool));
  const subject = readSubject(entry);
  const runId = sanitizeShortMeta(entry.runId);
  const stage = sanitizeShortMeta(entry.stage);
  const recordedAt =
    typeof entry.recordedAt === "string" && ISO_DATETIME_RE.test(entry.recordedAt.trim())
      ? entry.recordedAt.trim()
      : undefined;
  return Object.freeze({
    category: normalizeCategory(entry.category),
    ...(tool === undefined ? {} : { tool }),
    ...(subject === undefined ? {} : { subject }),
    ...(typeof entry.silentFailure === "boolean" ? { silentFailure: entry.silentFailure } : {}),
    summary,
    ...(runId === undefined ? {} : { runId }),
    ...(stage === undefined ? {} : { stage }),
    ...(recordedAt === undefined ? {} : { recordedAt }),
  });
}

export function describeHarnessProblem(entry: HarnessProblemInput): string {
  return withSubject(readSubject(entry), entry.summary);
}

export function formatHarnessProblemText(entry: string | HarnessProblemInput): string {
  if (typeof entry === "string") {
    return entry;
  }
  const tool = scrubName(entry.tool);
  const qualifiers = [normalizeCategory(entry.category), ...(tool ? [tool] : [])].join("/");
  const silentSuffix = entry.silentFailure ? ":silent" : "";
  return `[${qualifiers}${silentSuffix}] ${describeHarnessProblem(entry)}`;
}

function readStringField(rec: Record<string, unknown>, key: string): string | undefined {
  return typeof rec[key] === "string" ? rec[key] : undefined;
}

type WithholdText = (text: string) => boolean;
const withholdNothing: WithholdText = () => false;

function parseJsonProblemObject(
  rec: Record<string, unknown>,
  scrub: (text: string) => string,
  withhold: WithholdText,
): HarnessProblemEntry | null {
  const field = (key: string) => {
    const raw = readStringField(rec, key);
    return raw === undefined ? undefined : scrub(raw);
  };
  const summary = field("summary");
  if (summary !== undefined && summary.trim() !== "") {
    const tool = field("tool");
    const subject = field("subject");
    if (withhold(`${tool ?? ""} ${subject ?? ""} ${summary}`)) return null;
    return sanitizeHarnessProblemV1({
      category: normalizeCategory(rec.category),
      tool,
      subject,
      silentFailure: typeof rec.silentFailure === "boolean" ? rec.silentFailure : undefined,
      summary,
      runId: field("runId"),
      stage: field("stage"),
      recordedAt: field("recordedAt"),
    });
  }
  const fallback = field("problem") ?? field("message");
  const trimmed = fallback?.trim() ?? "";
  return trimmed === "" || withhold(trimmed) ? null : trimmed;
}

export function parseHarnessProblemJsonlLine(
  line: string,
  scrub: (text: string) => string = (text) => text,
  withhold: WithholdText = withholdNothing,
): HarnessProblemEntry | null {
  const trimmed = line.trim();
  if (trimmed === "") return null;
  const plainText = (raw: string): string | null => {
    const text = scrub(raw);
    return withhold(text) ? null : text;
  };
  if (!trimmed.startsWith("{") && !trimmed.startsWith('"')) {
    return plainText(trimmed);
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === "string") {
      const text = plainText(parsed)?.trim() ?? "";
      return text === "" ? null : text;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parseJsonProblemObject(parsed as Record<string, unknown>, scrub, withhold);
  } catch {
    return plainText(trimmed);
  }
}

function trimIncompleteRecord(text: string, requiresScrubbing: boolean): string {
  const start = text.lastIndexOf("\n") + 1;
  const partial = text.slice(start).trimStart();
  if (requiresScrubbing || partial.startsWith("{") || partial.startsWith('"')) {
    return text.slice(0, start);
  }
  let end = text.length;
  while (end > 0 && /\S/u.test(text.charAt(end - 1))) {
    end -= 1;
  }
  return text.slice(0, end);
}

function resolveSafeSinkPath(rootDir: string, sinkPath: string): string | null {
  if (rootDir.trim() === "" || sinkPath.trim() === "") return null;
  const resolvedSink = path.resolve(rootDir, sinkPath);
  try {
    const stat = fs.lstatSync(resolvedSink);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0) return null;
    const realRoot = fs.realpathSync(rootDir);
    const realSink = fs.realpathSync(resolvedSink);
    if (realSink !== realRoot && !realSink.startsWith(`${realRoot}${path.sep}`)) return null;
    return realSink;
  } catch {
    return null;
  }
}

export function readHarnessProblemsJsonlFile(
  rootDir: string,
  sinkPath: string,
  maxProblems = MAX_HARNESS_PROBLEMS,
  scrubText?: (text: string) => string,
  withhold?: WithholdText,
): readonly HarnessProblemEntry[] {
  const realSink = resolveSafeSinkPath(rootDir, sinkPath);
  if (realSink === null) return [];
  let rawText: string;
  try {
    const fd = fs.openSync(realSink, "r");
    try {
      const buf = Buffer.alloc(MAX_SINK_BYTES);
      const bytesRead = fs.readSync(fd, buf, 0, MAX_SINK_BYTES, 0);
      const text = buf.subarray(0, bytesRead).toString("utf8");
      rawText =
        fs.fstatSync(fd).size > bytesRead
          ? trimIncompleteRecord(text, scrubText !== undefined)
          : text;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
  const problems: HarnessProblemEntry[] = [];
  const scrubbedText = scrubText?.(rawText) ?? rawText;
  for (const line of scrubbedText.split(/\r?\n/u)) {
    const entry = parseHarnessProblemJsonlLine(line, scrubText, withhold);
    if (entry !== null) {
      problems.push(entry);
    }
    if (problems.length >= maxProblems) {
      break;
    }
  }
  return Object.freeze(problems);
}

function sanitizeOneHarnessProblem(raw: HarnessProblemEntry): HarnessProblemEntry | null {
  if (typeof raw === "string") {
    const cleaned = redactSensitiveTokens(stripControlCharacters(raw)).trim();
    return cleaned === "" ? null : cleaned.slice(0, MAX_HARNESS_PROBLEM_LEN);
  }
  return isHarnessProblemInput(raw) ? sanitizeHarnessProblemV1(raw) : null;
}

export function sanitizeHarnessProblems(
  problems: readonly HarnessProblemEntry[] | undefined,
): readonly HarnessProblemEntry[] | undefined {
  if (problems === undefined || problems.length === 0) {
    return undefined;
  }
  const sanitized: HarnessProblemEntry[] = [];
  for (const raw of problems) {
    const cleaned = sanitizeOneHarnessProblem(raw);
    if (cleaned !== null) {
      sanitized.push(cleaned);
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
  const marked = item.replace(INVISIBLE_RE, INVISIBLE_MARK).replace(/\p{Cc}/gu, " ");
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
  problems: readonly HarnessProblemEntry[] | undefined,
): readonly string[] | undefined {
  if (problems === undefined || problems.length === 0) {
    return undefined;
  }
  const seen = new Set<string>();
  const sanitized: string[] = [];
  for (const raw of problems) {
    if (typeof raw !== "string" && !isHarnessProblemInput(raw)) continue;
    const rawText = formatHarnessProblemText(raw);
    const base = sanitizeHarnessProblemLine(rawText, Number.MAX_SAFE_INTEGER);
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
