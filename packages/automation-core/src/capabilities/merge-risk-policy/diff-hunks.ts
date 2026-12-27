import type { DiffHunkSample } from "./types.ts";

interface MutableHunkEntry {
  readonly addedLines: string[];
  readonly removedLines: string[];
  readonly addedLineNumbers: number[];
  readonly removedLineNumbers: number[];
  readonly removedIfBlockLines: string[];
  readonly addedIfBlockLines: string[];
}

export type ParseUnifiedDiffHunksResult =
  | { readonly ok: true; readonly hunks: readonly DiffHunkSample[] }
  | { readonly ok: false; readonly reason: string };

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8");
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u;
const YAML_KEY_LINE_RE = /^(\s*)(?:-\s*)?([A-Za-z0-9_-]+)\s*:/u;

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
  const created: MutableHunkEntry = {
    addedLines: [],
    removedLines: [],
    addedLineNumbers: [],
    removedLineNumbers: [],
    removedIfBlockLines: [],
    addedIfBlockLines: [],
  };
  byFile.set(filename, created);
  return created;
}

interface ParserState {
  phase: "preamble" | "in-header" | "in-hunk";
  oldPath: string;
  currentEntry: MutableHunkEntry | undefined;
  remainingOld: number;
  remainingNew: number;
  oldLine: number;
  newLine: number;
  activeIfIndent: number | null;
}

function trackMultilineIfLine(
  state: ParserState,
  kind: "context" | "add" | "remove",
  content: string,
): void {
  const trimmed = content.trim();
  if (trimmed === "" || trimmed.startsWith("#")) return;
  const indent = content.length - content.trimStart().length;
  const keyMatch = YAML_KEY_LINE_RE.exec(content);
  if (keyMatch) {
    const keyIndent = keyMatch[1]?.length ?? indent;
    if ((keyMatch[2] ?? "").toLowerCase() === "if") {
      state.activeIfIndent = keyIndent;
    } else if (state.activeIfIndent !== null && keyIndent <= state.activeIfIndent) {
      state.activeIfIndent = null;
    }
    return;
  }
  if (state.activeIfIndent === null) return;
  if (indent <= state.activeIfIndent) {
    state.activeIfIndent = null;
    return;
  }
  if (kind === "remove") {
    state.currentEntry?.removedIfBlockLines.push(content);
  } else if (kind === "add") {
    state.currentEntry?.addedIfBlockLines.push(content);
  }
}

function parseHunkHeader(line: string) {
  const match = HUNK_HEADER_RE.exec(line);
  if (!match) return null;
  const oldCount = match[2] === undefined ? 1 : Number.parseInt(match[2], 10);
  const newCount = match[4] === undefined ? 1 : Number.parseInt(match[4], 10);
  return { oldCount, newCount, oldLine: Number(match[1]), newLine: Number(match[3]) };
}

function consumeHunkLine(state: ParserState, line: string): string | null {
  if (line.startsWith("\\ No newline at end of file")) return null;
  if (line.startsWith("+")) {
    const content = line.slice(1);
    state.currentEntry?.addedLines.push(content);
    state.currentEntry?.addedLineNumbers.push(state.newLine);
    trackMultilineIfLine(state, "add", content);
    state.remainingNew -= 1;
    state.newLine += 1;
  } else if (line.startsWith("-")) {
    const content = line.slice(1);
    state.currentEntry?.removedLines.push(content);
    state.currentEntry?.removedLineNumbers.push(state.oldLine);
    trackMultilineIfLine(state, "remove", content);
    state.remainingOld -= 1;
    state.oldLine += 1;
  } else if (line.startsWith(" ")) {
    trackMultilineIfLine(state, "context", line.slice(1));
    state.remainingOld -= 1;
    state.oldLine += 1;
    state.remainingNew -= 1;
    state.newLine += 1;
  } else {
    return "unexpected line inside unified diff hunk";
  }
  if (state.remainingOld < 0 || state.remainingNew < 0) {
    return "unified diff hunk line count exceeded header bounds";
  }
  if (state.remainingOld === 0 && state.remainingNew === 0) {
    state.phase = "preamble";
    state.activeIfIndent = null;
  }
  return null;
}

function consumeHeaderLine(
  state: ParserState,
  byFile: Map<string, MutableHunkEntry>,
  line: string,
): void {
  if (line.startsWith("--- ")) {
    state.oldPath = stripDiffPrefix(line.slice(4), "a/") ?? "";
    return;
  }
  if (line.startsWith("+++ ")) {
    const target = line.slice(4).trim();
    if (target === "/dev/null" && state.oldPath !== "") {
      state.currentEntry = resolveEntryForFile(byFile, state.oldPath);
      return;
    }
    const stripped = stripDiffPrefix(target, "b/");
    if (stripped !== null) {
      state.currentEntry = resolveEntryForFile(byFile, stripped);
    }
  }
}

function processDiffLine(
  state: ParserState,
  byFile: Map<string, MutableHunkEntry>,
  line: string,
): string | null {
  if (state.phase === "in-hunk") {
    return consumeHunkLine(state, line);
  }
  if (line.startsWith("diff --git ")) {
    state.phase = "in-header";
    state.oldPath = "";
    state.currentEntry = undefined;
    state.activeIfIndent = null;
    return null;
  }
  if (line.startsWith("@@ ")) {
    const counts = parseHunkHeader(line);
    if (!counts || !state.currentEntry) {
      return "malformed or unassociated unified diff hunk header";
    }
    state.remainingOld = counts.oldCount;
    state.remainingNew = counts.newCount;
    state.oldLine = counts.oldLine;
    state.newLine = counts.newLine;
    state.activeIfIndent = null;
    state.phase = counts.oldCount === 0 && counts.newCount === 0 ? "preamble" : "in-hunk";
    return null;
  }
  if (state.phase === "in-header") {
    consumeHeaderLine(state, byFile, line);
  }
  return null;
}

export function parseUnifiedDiffHunksStrict(diffText: string): ParseUnifiedDiffHunksResult {
  const byFile = new Map<string, MutableHunkEntry>();
  const state: ParserState = {
    phase: "preamble",
    oldPath: "",
    currentEntry: undefined,
    remainingOld: 0,
    remainingNew: 0,
    oldLine: 0,
    newLine: 0,
    activeIfIndent: null,
  };
  const lines = diffText.split(/\r?\n/u);
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  for (const line of lines) {
    const err = processDiffLine(state, byFile, line);
    if (err !== null) return { ok: false, reason: err };
  }

  if (state.phase === "in-hunk" && (state.remainingOld > 0 || state.remainingNew > 0)) {
    return { ok: false, reason: "truncated unified diff hunk before expected line count" };
  }

  return {
    ok: true,
    hunks: Object.freeze(
      [...byFile.entries()].map(([filename, data]) =>
        Object.freeze({
          filename,
          addedLines: Object.freeze(data.addedLines),
          removedLines: Object.freeze(data.removedLines),
          addedLineNumbers: Object.freeze(data.addedLineNumbers),
          removedLineNumbers: Object.freeze(data.removedLineNumbers),
          ...(data.removedIfBlockLines.length > 0
            ? { removedIfBlockLines: Object.freeze(data.removedIfBlockLines) }
            : {}),
          ...(data.addedIfBlockLines.length > 0
            ? { addedIfBlockLines: Object.freeze(data.addedIfBlockLines) }
            : {}),
        }),
      ),
    ),
  };
}

export function parseUnifiedDiffHunks(diffText: string): readonly DiffHunkSample[] {
  const result = parseUnifiedDiffHunksStrict(diffText);
  return result.ok ? result.hunks : Object.freeze([]);
}
