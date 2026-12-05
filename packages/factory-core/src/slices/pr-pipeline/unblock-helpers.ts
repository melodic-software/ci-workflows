/**
 * Pure Policy & Parsing Helpers for PR Unblock:
 * - High-signal CI log and check annotation excerpt extraction.
 * - Fail-closed allowlist validation for agent-requested review thread resolution.
 * Zero Node builtins, zero I/O.
 */

export const MAX_CHECK_EXCERPT_CHARS = 2000;
export const MAX_ENRICHED_FAILING_CHECKS = 5;
export const MAX_RESOLVED_THREADS = 25;
export const MAX_THREAD_REPLY_LENGTH = 400;

const ESC_CHAR = String.fromCharCode(0x1b);
const ANSI_ESCAPE_RE = new RegExp(`${ESC_CHAR}\\[[0-9;?]*[ -/]*[@-~]`, "gu");
const LOG_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s+/u;
const HIGH_SIGNAL_LINE_RE =
  /(?:##\[error\]|::error\b|ABOVE |VIOLATION:|\b(?:FAIL|FAILED|FAILURE)\b|Error:)/u;
const JOB_ID_URL_RE = /\/job\/(\d+)(?:[/?#]|$)/u;

export interface CheckRunRef {
  readonly id?: unknown;
  readonly details_url?: unknown;
  readonly detailsUrl?: unknown;
}

export interface CheckAnnotationLike {
  readonly path?: unknown;
  readonly start_line?: unknown;
  readonly annotation_level?: unknown;
  readonly title?: unknown;
  readonly message?: unknown;
}

export interface ValidatedResolvedThread {
  readonly id: string;
  readonly reply: string;
}

export interface RejectedResolvedThread {
  readonly id: string;
  readonly reason: string;
}

export interface ResolvedThreadsValidation {
  readonly accepted: readonly ValidatedResolvedThread[];
  readonly rejected: readonly RejectedResolvedThread[];
}

function stripAnsi(text: string): string {
  return text.replaceAll(ANSI_ESCAPE_RE, "");
}

function capChars(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars <= 3) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 3)}...`;
}

/**
 * Resolve a positive numeric GitHub Actions job ID from `details_url` (`/job/<id>`)
 * or fallback numeric check run `id`.
 */
export function resolveCheckRunJobId(checkRun: CheckRunRef): number | null {
  const rawUrl = String(checkRun.details_url ?? checkRun.detailsUrl ?? "");
  const match = JOB_ID_URL_RE.exec(rawUrl);
  if (match?.[1]) {
    const parsed = Number.parseInt(match[1], 10);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  const rawId = checkRun.id;
  if (typeof rawId === "number" && Number.isSafeInteger(rawId) && rawId > 0) {
    return rawId;
  }
  if (typeof rawId === "string" && /^[1-9]\d*$/u.test(rawId.trim())) {
    const parsed = Number.parseInt(rawId.trim(), 10);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return null;
}

/**
 * Format GitHub check-run annotations into a compact, ANSI-free excerpt capped at `maxChars`.
 */
export function formatCheckAnnotationsExcerpt(
  annotations: readonly CheckAnnotationLike[] | undefined,
  maxChars = MAX_CHECK_EXCERPT_CHARS,
): string {
  if (!Array.isArray(annotations) || annotations.length === 0) return "";
  const lines: string[] = [];
  for (const item of annotations) {
    if (!item || typeof item !== "object") continue;
    const msg = stripAnsi(String(item.message ?? ""))
      .replaceAll(/\s+/gu, " ")
      .trim();
    const title = stripAnsi(String(item.title ?? ""))
      .replaceAll(/\s+/gu, " ")
      .trim();
    if (!msg && !title) continue;
    const filePath = String(item.path ?? "").trim();
    const lineNum =
      typeof item.start_line === "number" &&
      Number.isInteger(item.start_line) &&
      item.start_line > 0
        ? `:${item.start_line}`
        : "";
    const level = String(item.annotation_level ?? "").trim();
    const loc = filePath ? `${filePath}${lineNum}` : "";
    const prefix = [loc, level ? `[${level}]` : "", title]
      .filter(Boolean)
      .join(" ");
    lines.push(prefix && msg ? `${prefix}: ${msg}` : prefix || msg);
  }
  return capChars(lines.join("\n"), maxChars);
}

/**
 * Extract high-signal failure lines (`##[error]`, `::error`, `ABOVE `, `VIOLATION:`,
 * `FAIL`, `Error:`) from a raw GitHub Actions job log, falling back to trailing lines
 * when no explicit error markers match.
 */
export function extractCiLogFailureExcerpt(
  rawLog: string,
  options: { readonly maxChars?: number; readonly tailLines?: number } = {},
): string {
  const maxChars = options.maxChars ?? MAX_CHECK_EXCERPT_CHARS;
  const tailLines = options.tailLines ?? 15;
  if (typeof rawLog !== "string" || rawLog.trim() === "") return "";

  const cleanedLines: string[] = [];
  const signalLines: string[] = [];
  let prevSignal = "";

  for (const rawLine of rawLog.split(/\r?\n/u)) {
    const cleaned = stripAnsi(rawLine).replace(LOG_TIMESTAMP_RE, "").trimEnd();
    const trimmed = cleaned.trim();
    if (trimmed === "") continue;
    cleanedLines.push(trimmed);
    if (HIGH_SIGNAL_LINE_RE.test(trimmed) && trimmed !== prevSignal) {
      signalLines.push(trimmed);
      prevSignal = trimmed;
    }
  }

  const chosen =
    signalLines.length > 0 ? signalLines : cleanedLines.slice(-tailLines);
  return capChars(chosen.join("\n"), maxChars);
}

function sanitizeThreadReply(raw: unknown): string {
  return String(raw ?? "")
    .replaceAll(/[\r\n]+/gu, " ")
    .replaceAll("\u2014", " - ")
    .replaceAll(/<!--|-->/gu, "")
    .replaceAll(/@([a-zA-Z0-9-]+)/gu, "@\u200b$1")
    .trim()
    .slice(0, MAX_THREAD_REPLY_LENGTH);
}

/**
 * Strictly validate agent-proposed `resolved_threads` against the exact trusted
 * unresolved thread IDs captured by `resolve-unblock` (fail-closed allowlist).
 */
export function validateResolvedThreads(
  requested: unknown,
  trustedThreadIds: readonly string[],
): ResolvedThreadsValidation {
  const trustedSet = new Set<string>();
  if (Array.isArray(trustedThreadIds)) {
    for (const id of trustedThreadIds) {
      const normalized = String(id ?? "").trim();
      if (normalized !== "") trustedSet.add(normalized);
    }
  }
  if (!Array.isArray(requested) || requested.length === 0) {
    return Object.freeze({
      accepted: Object.freeze([]),
      rejected: Object.freeze([]),
    });
  }

  const accepted: ValidatedResolvedThread[] = [];
  const rejected: RejectedResolvedThread[] = [];
  const seen = new Set<string>();

  for (const entry of requested) {
    if (!entry || typeof entry !== "object") {
      rejected.push(Object.freeze({ id: "", reason: "invalid-entry" }));
      continue;
    }
    const record = entry as { readonly id?: unknown; readonly reply?: unknown };
    const id = typeof record.id === "string" ? record.id.trim() : "";
    if (id === "" || !trustedSet.has(id)) {
      rejected.push(Object.freeze({ id, reason: "untrusted-thread-id" }));
      continue;
    }
    if (seen.has(id)) {
      rejected.push(Object.freeze({ id, reason: "duplicate-thread-id" }));
      continue;
    }
    if (accepted.length >= MAX_RESOLVED_THREADS) {
      rejected.push(Object.freeze({ id, reason: "max-items-exceeded" }));
      continue;
    }
    const reply = sanitizeThreadReply(record.reply);
    if (reply === "") {
      rejected.push(Object.freeze({ id, reason: "empty-reply" }));
      continue;
    }
    seen.add(id);
    accepted.push(Object.freeze({ id, reply }));
  }

  return Object.freeze({
    accepted: Object.freeze(accepted),
    rejected: Object.freeze(rejected),
  });
}
