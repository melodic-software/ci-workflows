import type { DiffHunkSample } from "./types.ts";

interface MutableHunkEntry {
  readonly addedLines: string[];
  readonly removedLines: string[];
}

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8");

const SIMPLE_ESCAPE_BYTES: Readonly<Record<string, number>> = Object.freeze({
  "\\": 0x5c,
  '"': 0x22,
  a: 0x07,
  b: 0x08,
  f: 0x0c,
  n: 0x0a,
  r: 0x0d,
  t: 0x09,
  v: 0x0b,
});

function decodeEscapeAt(inner: string, backslashIndex: number, bytes: number[]): number {
  const octal = inner.slice(backslashIndex + 1, backslashIndex + 4);
  if (/^[0-7]{3}$/u.test(octal)) {
    bytes.push(Number.parseInt(octal, 8));
    return 4;
  }
  const next = inner[backslashIndex + 1] ?? "";
  const mapped = SIMPLE_ESCAPE_BYTES[next];
  if (mapped !== undefined) {
    bytes.push(mapped);
    return 2;
  }
  if (next !== "") {
    bytes.push(...UTF8_ENCODER.encode(next));
    return 2;
  }
  bytes.push(0x5c);
  return 1;
}

function unquoteGitPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!(trimmed.startsWith('"') && trimmed.endsWith('"'))) {
    return trimmed;
  }
  const inner = trimmed.slice(1, -1);
  const bytes: number[] = [];
  let index = 0;
  while (index < inner.length) {
    if (inner[index] === "\\") {
      index += decodeEscapeAt(inner, index, bytes);
      continue;
    }
    const codePoint = inner.codePointAt(index);
    const char = codePoint === undefined ? "" : String.fromCodePoint(codePoint);
    bytes.push(...UTF8_ENCODER.encode(char));
    index += char.length || 1;
  }
  return UTF8_DECODER.decode(new Uint8Array(bytes));
}

function stripDiffPrefix(rawPath: string, prefix: "a/" | "b/"): string | null {
  const unquoted = unquoteGitPath(rawPath);
  return unquoted.startsWith(prefix) ? unquoted.slice(prefix.length) : null;
}

function resolveEntryForFile(
  byFile: Map<string, MutableHunkEntry>,
  filename: string,
): MutableHunkEntry {
  const existing = byFile.get(filename);
  if (existing) return existing;
  const created: MutableHunkEntry = { addedLines: [], removedLines: [] };
  byFile.set(filename, created);
  return created;
}

function recordDiffContentLine(entry: MutableHunkEntry | undefined, line: string): void {
  if (!entry || line.startsWith("+++ ") || line.startsWith("--- ") || line.startsWith("@@ ")) {
    return;
  }
  if (line.startsWith("+")) {
    entry.addedLines.push(line.slice(1));
  } else if (line.startsWith("-")) {
    entry.removedLines.push(line.slice(1));
  }
}

export function parseUnifiedDiffHunks(diffText: string): readonly DiffHunkSample[] {
  const byFile = new Map<string, MutableHunkEntry>();
  let currentEntry: MutableHunkEntry | undefined;
  let oldPath = "";
  for (const line of diffText.split(/\r?\n/u)) {
    if (line.startsWith("diff --git ")) {
      currentEntry = undefined;
      oldPath = "";
      continue;
    }
    if (line.startsWith("--- ")) {
      oldPath = stripDiffPrefix(line.slice(4), "a/") ?? "";
      continue;
    }
    if (line.startsWith("+++ ")) {
      const target = line.slice(4).trim();
      if (target === "/dev/null" && oldPath !== "") {
        currentEntry = resolveEntryForFile(byFile, oldPath);
        continue;
      }
      const stripped = stripDiffPrefix(target, "b/");
      if (stripped !== null) {
        currentEntry = resolveEntryForFile(byFile, stripped);
      }
      continue;
    }
    recordDiffContentLine(currentEntry, line);
  }
  return Object.freeze(
    [...byFile.entries()].map(([filename, data]) =>
      Object.freeze({
        filename,
        addedLines: Object.freeze(data.addedLines),
        removedLines: Object.freeze(data.removedLines),
      }),
    ),
  );
}
