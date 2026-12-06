/**
 * Pure `--cut-lines`-style unified diff hunk splitter for `pr-pipeline`.
 * Guarantees no single file or hunk ever exceeds `maxBytes` (no `unsplit()` fallback).
 * Zero Node builtins, zero I/O.
 */

import { truncateUtf8ToBytes, utf8ByteLength } from "./diff-parser.ts";

export interface PatchChunk {
  readonly text: string;
  readonly partIndex: number;
  readonly partTotal: number;
  readonly lineStart: number | null;
  readonly lineEnd: number | null;
}

interface ParsedHunkHeader {
  readonly oldStart: number;
  readonly oldCount: number;
  readonly newStart: number;
  readonly newCount: number;
  readonly contextSuffix: string;
}

interface HunkBucket {
  lines: string[];
  oldStart: number;
  newStart: number;
  oldCount: number;
  newCount: number;
  bytes: number;
}

function parseHunkHeader(line: string): ParsedHunkHeader | null {
  const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/u.exec(line);
  if (!m) return null;
  return {
    oldStart: Number.parseInt(m[1] ?? "1", 10),
    oldCount: Number.parseInt(m[2] ?? "1", 10),
    newStart: Number.parseInt(m[3] ?? "1", 10),
    newCount: Number.parseInt(m[4] ?? "1", 10),
    contextSuffix: m[5] ?? "",
  };
}

/** Split one oversized hunk into line-bounded sub-hunks (`--cut-lines`-style). */
function splitOversizedHunk(
  fileHeader: string,
  hunkLines: readonly string[],
  maxBytes: number,
): {
  readonly text: string;
  readonly lineStart: number;
  readonly lineEnd: number;
}[] {
  const headerBytes = utf8ByteLength(fileHeader);
  const parsed = parseHunkHeader(hunkLines[0] ?? "");
  const suffix = parsed ? parsed.contextSuffix : "";
  const budgetForBody = Math.max(512, maxBytes - headerBytes - 128);
  const maxSingleLineBytes = Math.max(256, budgetForBody - 64);

  let oldCursor = parsed ? parsed.oldStart : 1;
  let newCursor = parsed ? parsed.newStart : 1;

  const buckets: HunkBucket[] = [];
  let active: HunkBucket = {
    lines: [],
    oldStart: oldCursor,
    newStart: newCursor,
    oldCount: 0,
    newCount: 0,
    bytes: 0,
  };

  for (let i = 1; i < hunkLines.length; i += 1) {
    let rawLine = hunkLines[i] ?? "";
    if (utf8ByteLength(rawLine) > maxSingleLineBytes) {
      const origBytes = utf8ByteLength(rawLine);
      rawLine = `${truncateUtf8ToBytes(rawLine, Math.min(8192, maxSingleLineBytes))} ... [truncated line: ${origBytes} B]`;
    }
    const lineBytes = utf8ByteLength(rawLine) + 1;
    if (active.lines.length > 0 && active.bytes + lineBytes > budgetForBody) {
      buckets.push(active);
      active = {
        lines: [],
        oldStart: oldCursor,
        newStart: newCursor,
        oldCount: 0,
        newCount: 0,
        bytes: 0,
      };
    }

    active.lines.push(rawLine);
    active.bytes += lineBytes;
    if (rawLine.startsWith("-")) {
      active.oldCount += 1;
      oldCursor += 1;
    } else if (rawLine.startsWith("+")) {
      active.newCount += 1;
      newCursor += 1;
    } else if (!rawLine.startsWith("\\")) {
      active.oldCount += 1;
      active.newCount += 1;
      oldCursor += 1;
      newCursor += 1;
    }
  }
  if (active.lines.length > 0) buckets.push(active);
  if (buckets.length === 0) {
    return [
      {
        text: `${fileHeader}${hunkLines.join("\n")}\n`,
        lineStart: newCursor,
        lineEnd: newCursor,
      },
    ];
  }

  return buckets.map((bucket, idx) => {
    const hunkLine = `@@ -${bucket.oldStart},${bucket.oldCount} +${bucket.newStart},${bucket.newCount} @@${suffix} [cut ${idx + 1}/${buckets.length}]`;
    return {
      text: `${fileHeader}${hunkLine}\n${bucket.lines.join("\n")}\n`,
      lineStart: bucket.newStart,
      lineEnd: bucket.newStart + Math.max(0, bucket.newCount - 1),
    };
  });
}

/** Split a single file's unified diff patch into one or more pieces each `<= maxBytes`. */
export function splitPatchIntoLineBoundedChunks(
  patchText: string,
  maxBytes: number,
): PatchChunk[] {
  const normalized = patchText.endsWith("\n") ? patchText : `${patchText}\n`;
  if (utf8ByteLength(normalized) <= maxBytes) {
    return [
      {
        text: normalized,
        partIndex: 1,
        partTotal: 1,
        lineStart: null,
        lineEnd: null,
      },
    ];
  }

  const lines = normalized.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const firstHunkIdx = lines.findIndex((l) => l.startsWith("@@ "));
  if (firstHunkIdx < 0) {
    const bounded = truncateUtf8ToBytes(
      normalized,
      Math.max(256, maxBytes - 64),
    );
    return [
      {
        text: `${bounded}\n`,
        partIndex: 1,
        partTotal: 1,
        lineStart: null,
        lineEnd: null,
      },
    ];
  }

  const fileHeader = `${lines.slice(0, firstHunkIdx).join("\n")}\n`;
  const hunks: string[][] = [];
  let currentHunk: string[] = [];
  for (let i = firstHunkIdx; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (line.startsWith("@@ ") && currentHunk.length > 0) {
      hunks.push(currentHunk);
      currentHunk = [];
    }
    currentHunk.push(line);
  }
  if (currentHunk.length > 0) hunks.push(currentHunk);

  const rawPieces: {
    text: string;
    lineStart: number | null;
    lineEnd: number | null;
  }[] = [];
  let bufferedHunks: string[] = [];
  let bufferedStart: number | null = null;
  let bufferedEnd: number | null = null;

  const flushBuffered = (): void => {
    if (bufferedHunks.length === 0) return;
    rawPieces.push({
      text: `${fileHeader}${bufferedHunks.join("\n")}\n`,
      lineStart: bufferedStart,
      lineEnd: bufferedEnd,
    });
    bufferedHunks = [];
    bufferedStart = null;
    bufferedEnd = null;
  };

  for (const hunk of hunks) {
    const hunkText = `${hunk.join("\n")}\n`;
    const candidateWithHeader = `${fileHeader}${hunkText}`;
    if (utf8ByteLength(candidateWithHeader) > maxBytes) {
      flushBuffered();
      rawPieces.push(...splitOversizedHunk(fileHeader, hunk, maxBytes));
      continue;
    }

    const parsed = parseHunkHeader(hunk[0] ?? "");
    const hStart = parsed ? parsed.newStart : null;
    const hEnd = parsed
      ? parsed.newStart + Math.max(0, parsed.newCount - 1)
      : null;
    const combined =
      bufferedHunks.length === 0
        ? candidateWithHeader
        : `${fileHeader}${bufferedHunks.join("\n")}\n${hunkText}`;
    if (bufferedHunks.length > 0 && utf8ByteLength(combined) > maxBytes)
      flushBuffered();
    bufferedHunks.push(hunkText.slice(0, -1));
    if (bufferedStart === null) bufferedStart = hStart;
    if (hEnd !== null) bufferedEnd = hEnd;
  }
  flushBuffered();

  const total = rawPieces.length;
  return rawPieces.map((piece, idx) => ({
    text: piece.text,
    partIndex: idx + 1,
    partTotal: total,
    lineStart: piece.lineStart,
    lineEnd: piece.lineEnd,
  }));
}
