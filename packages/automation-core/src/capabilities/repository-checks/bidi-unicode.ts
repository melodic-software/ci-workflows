/**
 * Pure-TS scanner for Trojan Source / BiDi Unicode control characters and
 * unclassified non-UTF-8 text files, matching
 * `standards/components/bidi-unicode/check-bidi-unicode.mjs`.
 * Zero filesystem, process, or network imports.
 */

import { globMatchesPath } from "#shared/runtime/index.ts";

import {
  BINARY_EXTENSIONS,
  type BidiCodepointRule,
  CODEPOINT_RULES,
  TEXT_BASENAMES,
  TEXT_EXTENSIONS,
} from "./bidi-unicode-tables.ts";

export {
  BINARY_EXTENSIONS,
  type BidiCodepointRule,
  CODEPOINT_RULES,
  TEXT_BASENAMES,
  TEXT_EXTENSIONS,
};

export interface BidiScanEntry {
  readonly path: string;
  readonly content?: string;
  readonly bytes?: Uint8Array;
}

export interface BidiFinding {
  readonly rule: "bidi-unicode";
  readonly severity: "error" | "warning";
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly codePoint: string;
  readonly category: string;
  readonly message: string;
}

export interface BidiScanOutcome {
  readonly findings: readonly BidiFinding[];
  readonly scannedCount: number;
  readonly skippedBinaryCount: number;
}

const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });
const UTF8_LENIENT_DECODER = new TextDecoder("utf-8", { fatal: false });
const UTF16_LE_DECODER = new TextDecoder("utf-16le", { fatal: false });
const UTF16_BE_DECODER = new TextDecoder("utf-16be", { fatal: false });

function normalizePath(filePath: string): string {
  return filePath.replaceAll("\\", "/").replace(/^\.\//u, "");
}

function fileBasename(filePath: string): string {
  const normalized = normalizePath(filePath);
  const slash = normalized.lastIndexOf("/");
  return slash >= 0 ? normalized.slice(slash + 1) : normalized;
}

function fileExtensionLower(filePath: string): string {
  const base = fileBasename(filePath);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot).toLowerCase();
}

export const BIDI_UNICODE_REGEX = new RegExp(
  [
    "\\u0000",
    "\\u061C",
    "\\u200B-\\u200F",
    "\\u202A-\\u202E",
    "\\u2060-\\u2064",
    "\\u2066-\\u2069",
    "\\uFE00-\\uFE0F",
    "\\uFEFF",
    "\\u{E0000}-\\u{E007F}",
    "\\u{E0100}-\\u{E01EF}",
  ]
    .join("")
    .replace(/^/, "[")
    .concat("]"),
  "u",
);

export function classifyCodePoint(codePoint: number): string | null {
  for (const rule of CODEPOINT_RULES) {
    if (codePoint >= rule.start && codePoint <= rule.end) {
      return rule.category;
    }
  }
  return null;
}

export function formatCodePoint(codePoint: number): string {
  return `U+${codePoint.toString(16).toUpperCase().padStart(4, "0")}`;
}

export function hasUtf16Bom(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 2 &&
    ((bytes[0] === 0xff && bytes[1] === 0xfe) ||
      (bytes[0] === 0xfe && bytes[1] === 0xff))
  );
}

export function isValidUtf8(bytes: Uint8Array): boolean {
  try {
    UTF8_FATAL_DECODER.decode(bytes);
    return true;
  } catch {
    return false;
  }
}

export function isBinaryPath(filePath: string): boolean {
  return BINARY_EXTENSIONS.has(fileExtensionLower(filePath));
}

export function isKnownTextPath(filePath: string): boolean {
  const ext = fileExtensionLower(filePath);
  if (ext.length > 0) {
    return TEXT_EXTENSIONS.has(ext);
  }
  return TEXT_BASENAMES.has(fileBasename(filePath).toLowerCase());
}

/**
 * Decode raw file bytes respecting UTF-16 LE/BE BOMs and falling back to UTF-8.
 */
export function decodeBidiCandidateBytes(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    const evenLength = bytes.length - (bytes.length % 2);
    return UTF16_LE_DECODER.decode(bytes.subarray(0, evenLength));
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    const evenLength = bytes.length - (bytes.length % 2);
    return UTF16_BE_DECODER.decode(bytes.subarray(0, evenLength));
  }
  return UTF8_LENIENT_DECODER.decode(bytes);
}

/**
 * Scan decoded text line-by-line for hidden/BiDi Unicode control characters across all 10 rule ranges.
 */
export function scanTextForBidiUnicode(
  text: string,
  filePath: string,
  severity: "error" | "warning" = "error",
): readonly BidiFinding[] {
  const normalized = normalizePath(filePath);
  const findings: BidiFinding[] = [];
  let line = 1;
  let column = 1;
  for (const ch of text) {
    const codePoint = ch.codePointAt(0);
    if (codePoint === undefined) continue;
    if (ch === "\n") {
      line += 1;
      column = 1;
      continue;
    }
    const category = classifyCodePoint(codePoint);
    if (category !== null) {
      const formatted = formatCodePoint(codePoint);
      findings.push(
        Object.freeze({
          rule: "bidi-unicode" as const,
          severity,
          file: normalized,
          line,
          column,
          codePoint: formatted,
          category,
          message: `${category} (${formatted}) detected at line ${String(line)}, column ${String(column)}`,
        }),
      );
    }
    column += 1;
  }
  return Object.freeze(findings);
}

/**
 * Scan raw bytes for BiDi/hidden codepoints plus fatal UTF-8 validation on unclassified paths.
 */
export function scanBytesForBidiUnicode(
  bytes: Uint8Array,
  filePath: string,
  severity: "error" | "warning" = "error",
  gitBinaryPaths?: ReadonlySet<string>,
): { readonly skipped: boolean; readonly findings: readonly BidiFinding[] } {
  const normalized = normalizePath(filePath);
  if (isBinaryPath(normalized)) {
    return Object.freeze({ skipped: true, findings: Object.freeze([]) });
  }
  const knownText = isKnownTextPath(normalized);
  if (!knownText && gitBinaryPaths?.has(normalized)) {
    return Object.freeze({ skipped: true, findings: Object.freeze([]) });
  }

  const decoded = decodeBidiCandidateBytes(bytes);
  const findings = [...scanTextForBidiUnicode(decoded, normalized, severity)];
  if (!knownText && !hasUtf16Bom(bytes) && !isValidUtf8(bytes)) {
    findings.push(
      Object.freeze({
        rule: "bidi-unicode" as const,
        severity,
        file: normalized,
        line: 1,
        column: 1,
        codePoint: "non-UTF-8",
        category: "unclassified-non-utf8",
        message: "unclassified non-UTF-8 file bytes detected",
      }),
    );
  }
  return Object.freeze({ skipped: false, findings: Object.freeze(findings) });
}

function isExcludedPath(
  normalizedPath: string,
  excludePaths: readonly string[],
): boolean {
  return excludePaths.some((glob) => globMatchesPath(glob, normalizedPath));
}

/**
 * Scan repository entries with optional git-attributes binary path set, exclusions, and ratchet severity mode.
 */
export function scanRepositoryEntriesForBidiUnicode(
  entries: readonly BidiScanEntry[],
  mode: "off" | "warn" | "error" = "error",
  gitBinaryPaths?: ReadonlySet<string>,
  excludePaths: readonly string[] = [],
): BidiScanOutcome {
  if (mode === "off") {
    return Object.freeze({
      findings: Object.freeze([]),
      scannedCount: 0,
      skippedBinaryCount: 0,
    });
  }
  const severity: "error" | "warning" = mode === "warn" ? "warning" : "error";
  const findings: BidiFinding[] = [];
  let scannedCount = 0;
  let skippedBinaryCount = 0;

  for (const entry of entries) {
    const normalized = normalizePath(entry.path);
    if (isExcludedPath(normalized, excludePaths)) {
      continue;
    }
    if (entry.bytes) {
      const result = scanBytesForBidiUnicode(
        entry.bytes,
        normalized,
        severity,
        gitBinaryPaths,
      );
      if (result.skipped) {
        skippedBinaryCount += 1;
      } else {
        scannedCount += 1;
        findings.push(...result.findings);
      }
      continue;
    }
    if (
      isBinaryPath(normalized) ||
      (!isKnownTextPath(normalized) && gitBinaryPaths?.has(normalized))
    ) {
      skippedBinaryCount += 1;
      continue;
    }
    scannedCount += 1;
    findings.push(
      ...scanTextForBidiUnicode(entry.content ?? "", normalized, severity),
    );
  }

  return Object.freeze({
    findings: Object.freeze(findings),
    scannedCount,
    skippedBinaryCount,
  });
}

/**
 * Ratchet adapter compatible with `evaluatePolicyRatchets`.
 */
export function evaluateBidiUnicode(
  files: readonly BidiScanEntry[],
  mode: "off" | "warn" | "error" = "error",
  gitBinaryPaths?: ReadonlySet<string>,
  excludePaths: readonly string[] = [],
): readonly BidiFinding[] {
  return scanRepositoryEntriesForBidiUnicode(
    files,
    mode,
    gitBinaryPaths,
    excludePaths,
  ).findings;
}
