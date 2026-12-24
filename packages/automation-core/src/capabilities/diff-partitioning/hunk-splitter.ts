import { truncateUtf8ToBytes, utf8ByteLength } from "#shared/runtime/index.ts";

export interface PatchChunk {
  readonly text: string;
  readonly partIndex: number;
  readonly partTotal: number;
  /** Whether the text lacks a part of the patch. */
  readonly truncated: boolean;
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

export const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/u;

interface MutableHunkBucket {
  lines: string[];
  oldStart: number;
  newStart: number;
  oldCount: number;
  newCount: number;
  bytes: number;
  truncated: boolean;
}

function parseHunkHeader(line: string): ParsedHunkHeader | null {
  const m = HUNK_HEADER_RE.exec(line);
  if (!m) return null;
  return {
    oldStart: Number.parseInt(m[1] ?? "1", 10),
    oldCount: Number.parseInt(m[2] ?? "1", 10),
    newStart: Number.parseInt(m[3] ?? "1", 10),
    newCount: Number.parseInt(m[4] ?? "1", 10),
    contextSuffix: m[5] ?? "",
  };
}

function advanceBucketCursors(
  active: MutableHunkBucket,
  rawLine: string,
  cursors: { oldCursor: number; newCursor: number },
): void {
  if (rawLine.startsWith("-")) {
    active.oldCount += 1;
    cursors.oldCursor += 1;
  } else if (rawLine.startsWith("+")) {
    active.newCount += 1;
    cursors.newCursor += 1;
  } else if (!rawLine.startsWith("\\")) {
    active.oldCount += 1;
    active.newCount += 1;
    cursors.oldCursor += 1;
    cursors.newCursor += 1;
  }
}

function boundLineLength(rawLine: string, maxSingleLineBytes: number): string {
  if (utf8ByteLength(rawLine) <= maxSingleLineBytes) return rawLine;
  const origBytes = utf8ByteLength(rawLine);
  const clipped = truncateUtf8ToBytes(rawLine, Math.min(8192, maxSingleLineBytes));
  return `${clipped} ... [truncated line: ${origBytes} B]`;
}

function newBucket(cursors: {
  readonly oldCursor: number;
  readonly newCursor: number;
}): MutableHunkBucket {
  return {
    lines: [],
    oldStart: cursors.oldCursor,
    newStart: cursors.newCursor,
    oldCount: 0,
    newCount: 0,
    bytes: 0,
    truncated: false,
  };
}

function splitOversizedHunk(
  fileHeader: string,
  hunkLines: readonly string[],
  maxBytes: number,
): readonly {
  readonly text: string;
  readonly truncated: boolean;
  readonly lineStart: number;
  readonly lineEnd: number;
}[] {
  const headerBytes = utf8ByteLength(fileHeader);
  const parsed = parseHunkHeader(hunkLines[0] ?? "");
  const suffix = parsed ? parsed.contextSuffix : "";
  const budgetForBody = Math.max(512, maxBytes - headerBytes - 128);
  const maxSingleLineBytes = Math.max(256, budgetForBody - 64);
  const cursors = {
    oldCursor: parsed ? parsed.oldStart : 1,
    newCursor: parsed ? parsed.newStart : 1,
  };

  const buckets: MutableHunkBucket[] = [];
  let active = newBucket(cursors);

  for (let i = 1; i < hunkLines.length; i += 1) {
    const rawLine = boundLineLength(hunkLines[i] ?? "", maxSingleLineBytes);
    const lineBytes = utf8ByteLength(rawLine) + 1;
    if (active.lines.length > 0 && active.bytes + lineBytes > budgetForBody) {
      buckets.push(active);
      active = newBucket(cursors);
    }
    active.lines.push(rawLine);
    active.bytes += lineBytes;
    active.truncated ||= rawLine !== hunkLines[i];
    advanceBucketCursors(active, rawLine, cursors);
  }
  if (active.lines.length > 0) buckets.push(active);
  if (buckets.length === 0) {
    return [
      {
        text: `${fileHeader}${hunkLines.join("\n")}\n`,
        truncated: false,
        lineStart: cursors.newCursor,
        lineEnd: cursors.newCursor,
      },
    ];
  }
  return buckets.map((bucket, idx) => {
    const hunkLine = `@@ -${bucket.oldStart},${bucket.oldCount} +${bucket.newStart},${bucket.newCount} @@${suffix} [cut ${idx + 1}/${buckets.length}]`;
    return {
      text: `${fileHeader}${hunkLine}\n${bucket.lines.join("\n")}\n`,
      truncated: bucket.truncated,
      lineStart: bucket.newStart,
      lineEnd: bucket.newStart + Math.max(0, bucket.newCount - 1),
    };
  });
}

function collectRawHunks(lines: readonly string[], firstHunkIdx: number): string[][] {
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
  return hunks;
}

function resolveHunkRange(hunkHeaderLine: string): {
  readonly start: number | null;
  readonly end: number | null;
} {
  const parsed = parseHunkHeader(hunkHeaderLine);
  if (!parsed) return { start: null, end: null };
  return {
    start: parsed.newStart,
    end: parsed.newStart + Math.max(0, parsed.newCount - 1),
  };
}

function packHunksIntoBoundedPieces(
  fileHeader: string,
  hunks: readonly (readonly string[])[],
  maxBytes: number,
) {
  const rawPieces: {
    text: string;
    truncated: boolean;
    lineStart: number | null;
    lineEnd: number | null;
  }[] = [];
  const headerBytes = utf8ByteLength(fileHeader);
  let buffered: string[] = [];
  let bufferedBytes = headerBytes;
  let startLine: number | null = null;
  let endLine: number | null = null;

  const flush = (): void => {
    if (buffered.length === 0) return;
    rawPieces.push({
      text: `${fileHeader}${buffered.join("\n")}\n`,
      truncated: false,
      lineStart: startLine,
      lineEnd: endLine,
    });
    buffered = [];
    bufferedBytes = headerBytes;
    startLine = null;
    endLine = null;
  };

  for (const hunk of hunks) {
    const hunkBody = hunk.join("\n");
    const hunkBytes = utf8ByteLength(hunkBody) + 1;
    if (headerBytes + hunkBytes > maxBytes) {
      flush();
      rawPieces.push(...splitOversizedHunk(fileHeader, hunk, maxBytes));
      continue;
    }
    const range = resolveHunkRange(hunk[0] ?? "");
    if (bufferedBytes + hunkBytes > maxBytes) flush();
    buffered.push(hunkBody);
    bufferedBytes += hunkBytes;
    startLine ??= range.start;
    if (range.end !== null) endLine = range.end;
  }
  flush();
  return rawPieces;
}

export function splitPatchIntoLineBoundedChunks(
  patchText: string,
  maxBytes: number,
): readonly PatchChunk[] {
  const normalized = patchText.endsWith("\n") ? patchText : `${patchText}\n`;
  if (utf8ByteLength(normalized) <= maxBytes) {
    return Object.freeze([
      Object.freeze({
        text: normalized,
        partIndex: 1,
        partTotal: 1,
        truncated: false,
        lineStart: null,
        lineEnd: null,
      }),
    ]);
  }
  const lines = normalized.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const firstHunkIdx = lines.findIndex((l) => l.startsWith("@@ "));
  if (firstHunkIdx < 0) {
    const bounded = truncateUtf8ToBytes(normalized, Math.max(256, maxBytes - 64));
    return Object.freeze([
      Object.freeze({
        text: `${bounded}\n`,
        partIndex: 1,
        partTotal: 1,
        truncated: true,
        lineStart: null,
        lineEnd: null,
      }),
    ]);
  }

  const fileHeader = `${lines.slice(0, firstHunkIdx).join("\n")}\n`;
  const rawPieces = packHunksIntoBoundedPieces(
    fileHeader,
    collectRawHunks(lines, firstHunkIdx),
    maxBytes,
  );
  const total = rawPieces.length;
  return Object.freeze(
    rawPieces.map((piece, idx) =>
      Object.freeze({
        text: piece.text,
        partIndex: idx + 1,
        partTotal: total,
        truncated: piece.truncated,
        lineStart: piece.lineStart,
        lineEnd: piece.lineEnd,
      }),
    ),
  );
}
