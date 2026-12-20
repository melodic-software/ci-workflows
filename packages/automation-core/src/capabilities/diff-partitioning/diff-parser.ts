/**
 * Pure git-diff parser (`--raw -z`, `--numstat -z`, unified diff splitter).
 * Zero Node builtins, zero I/O.
 */

import {
  trimTrailingChar,
  truncateUtf8ToBytes,
  utf8ByteLength,
} from "#shared/runtime/index.ts";

export { truncateUtf8ToBytes, utf8ByteLength };

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8");

const ESCAPE_BYTE_MAP: Readonly<Record<string, number>> = Object.freeze({
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
});

export interface GitRawEntry {
  readonly oldMode: string;
  readonly newMode: string;
  readonly oldBlob: string;
  readonly newBlob: string;
  readonly status: string;
  readonly score: number | null;
  readonly path: string;
  readonly oldPath: string | null;
}

export interface GitNumstatEntry {
  readonly path: string;
  readonly oldPath: string | null;
  readonly additions: number;
  readonly deletions: number;
  readonly isBinary: boolean;
}

function parseRawScore(statusToken: string): number | null {
  const scoreStr = statusToken.slice(1);
  return /^\d+$/u.test(scoreStr) ? Number.parseInt(scoreStr, 10) : null;
}

function readNextRawRecord(
  tokens: readonly string[],
  startIdx: number,
): { readonly entry: GitRawEntry | null; readonly nextIdx: number } {
  const header = tokens[startIdx] ?? "";
  let index = startIdx + 1;
  if (header === "") return { entry: null, nextIdx: index };
  const clean = header.startsWith(":") ? header.slice(1) : header;
  const parts = clean.trim().split(/\s+/u);
  if (parts.length < 5) return { entry: null, nextIdx: index };

  const [
    oldMode = "",
    newMode = "",
    oldBlob = "",
    newBlob = "",
    rawStatus = "",
  ] = parts;
  const letter = rawStatus.charAt(0);
  const hasDualPath = letter === "R" || letter === "C";
  const oldPath = hasDualPath ? (tokens[index++] ?? "") : "";
  const filePath = tokens[index++] ?? "";
  if (filePath === "") return { entry: null, nextIdx: index };

  return {
    entry: Object.freeze({
      oldMode,
      newMode,
      oldBlob,
      newBlob,
      status: rawStatus,
      score: parseRawScore(rawStatus),
      path: filePath,
      oldPath: hasDualPath ? oldPath || null : null,
    }),
    nextIdx: index,
  };
}

/** Parse NUL-delimited `git diff --raw --no-abbrev -z` output. */
export function parseGitDiffRaw(rawText: string): readonly GitRawEntry[] {
  if (!rawText) return Object.freeze([]);
  const tokens = rawText.split("\0");
  const entries: GitRawEntry[] = [];
  let index = 0;
  while (index < tokens.length) {
    const parsed = readNextRawRecord(tokens, index);
    index = parsed.nextIdx;
    if (parsed.entry) entries.push(parsed.entry);
  }
  return Object.freeze(entries);
}

function readNextNumstatRecord(
  tokens: readonly string[],
  startIdx: number,
): { readonly entry: GitNumstatEntry | null; readonly nextIdx: number } {
  const record = tokens[startIdx] ?? "";
  let index = startIdx + 1;
  if (record === "") return { entry: null, nextIdx: index };
  const firstTab = record.indexOf("\t");
  const secondTab = firstTab < 0 ? -1 : record.indexOf("\t", firstTab + 1);
  if (secondTab < 0) return { entry: null, nextIdx: index };

  const addStr = record.slice(0, firstTab);
  const delStr = record.slice(firstTab + 1, secondTab);
  const restPath = record.slice(secondTab + 1);
  const isBinary = addStr === "-" || delStr === "-";
  const additions = isBinary ? 0 : Number.parseInt(addStr, 10) || 0;
  const deletions = isBinary ? 0 : Number.parseInt(delStr, 10) || 0;

  if (restPath === "") {
    const oldPath = tokens[index] ?? "";
    const newPath = tokens[index + 1] ?? "";
    index += 2;
    if (newPath === "") return { entry: null, nextIdx: index };
    return {
      entry: Object.freeze({
        path: newPath,
        oldPath: oldPath || null,
        additions,
        deletions,
        isBinary,
      }),
      nextIdx: index,
    };
  }
  return {
    entry: Object.freeze({
      path: restPath,
      oldPath: null,
      additions,
      deletions,
      isBinary,
    }),
    nextIdx: index,
  };
}

/** Parse NUL-delimited `git diff --numstat -z` output. */
export function parseGitDiffNumstat(
  numstatText: string,
): readonly GitNumstatEntry[] {
  if (!numstatText) return Object.freeze([]);
  const tokens = numstatText.split("\0");
  const entries: GitNumstatEntry[] = [];
  let index = 0;
  while (index < tokens.length) {
    const parsed = readNextNumstatRecord(tokens, index);
    index = parsed.nextIdx;
    if (parsed.entry) entries.push(parsed.entry);
  }
  return Object.freeze(entries);
}

function decodeEscapeAt(
  inner: string,
  slashIdx: number,
): { readonly bytes: readonly number[]; readonly nextIdx: number } {
  const oct = /^([0-7]{3})/u.exec(inner.slice(slashIdx + 1));
  if (oct) {
    return {
      bytes: [Number.parseInt(oct[1] ?? "0", 8)],
      nextIdx: slashIdx + 3,
    };
  }
  const next = inner[slashIdx + 1] ?? "";
  const mapped = Object.hasOwn(ESCAPE_BYTE_MAP, next)
    ? ESCAPE_BYTE_MAP[next]
    : undefined;
  return {
    bytes: mapped === undefined ? [...TEXT_ENCODER.encode(next)] : [mapped],
    nextIdx: slashIdx + 1,
  };
}

function unquoteGitPath(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"')) {
    return trimTrailingChar(raw, "\t");
  }
  const inner = raw.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i] ?? "";
    if (ch !== "\\" || i + 1 >= inner.length) {
      bytes.push(...TEXT_ENCODER.encode(ch));
      continue;
    }
    const decoded = decodeEscapeAt(inner, i);
    bytes.push(...decoded.bytes);
    i = decoded.nextIdx;
  }
  return TEXT_DECODER.decode(Uint8Array.from(bytes));
}

function extractLineTarget(line: string, nextLine: string): string | null {
  if (line.startsWith("+++ b/")) return unquoteGitPath(line.slice(6));
  if (line.startsWith('+++ "b/')) return unquoteGitPath(`"${line.slice(7)}`);
  if (line.startsWith("rename to ")) return unquoteGitPath(line.slice(10));
  if (line.startsWith("copy to ")) return unquoteGitPath(line.slice(8));
  if (nextLine === "+++ /dev/null") {
    if (line.startsWith("--- a/")) return unquoteGitPath(line.slice(6));
    if (line.startsWith('--- "a/')) return unquoteGitPath(`"${line.slice(7)}`);
  }
  return null;
}

function extractTargetPathFromDiffBlock(
  headerLine: string,
  blockLines: readonly string[],
): string {
  const limit = Math.min(blockLines.length, 10);
  for (let i = 1; i < limit; i += 1) {
    const line = trimTrailingChar(blockLines[i] ?? "", "\t");
    if (line.startsWith("@@ ")) break;
    const nextLine = trimTrailingChar(blockLines[i + 1] ?? "", "\t");
    const target = extractLineTarget(line, nextLine);
    if (target !== null) return target;
  }
  const match =
    /^diff --git (?:"a\/((?:[^"\\]|\\.)+)"|a\/(\S+)) (?:"b\/((?:[^"\\]|\\.)+)"|b\/(\S+))$/u.exec(
      headerLine,
    );
  if (!match) return "";
  const rawMatch = match[3] ?? match[4] ?? match[1] ?? match[2] ?? "";
  const quoted = Boolean(match[3] || (match[1] && !match[4]));
  return quoted ? unquoteGitPath(`"${rawMatch}"`) : unquoteGitPath(rawMatch);
}

/** Split a unified `git diff` string into per-file patch text keyed by path. */
export function splitUnifiedDiffByFile(
  diffText: string,
): ReadonlyMap<string, string> {
  const byFile = new Map<string, string>();
  if (!diffText) return byFile;
  const lines = diffText.split("\n");
  let current: string[] = [];

  const flush = (): void => {
    if (current.length === 0) return;
    const targetPath = extractTargetPathFromDiffBlock(
      current[0] ?? "",
      current,
    );
    if (targetPath !== "") {
      const body = current.join("\n");
      byFile.set(targetPath, body.endsWith("\n") ? body : `${body}\n`);
    }
    current = [];
  };

  for (const line of lines) {
    if (line.startsWith("diff --git ")) flush();
    if (current.length > 0 || line.startsWith("diff --git ")) {
      current.push(line);
    }
  }
  flush();
  return byFile;
}
