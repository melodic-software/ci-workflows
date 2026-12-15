/**
 * Test block extractors and helper assertion scanners for `cant-fail-scanner.ts`.
 * Zero filesystem, process, or network imports.
 */

import {
  isRegexStart,
  maskJsLiterals,
  skipJsRegexLiteral,
} from "./cant-fail-patterns.ts";

function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function stepInsideQuoteComment(
  line: string,
  col: number,
  state: { quote: string; inBlockComment: boolean },
): number | null {
  const ch = line[col] ?? "";
  const next = line[col + 1] ?? "";
  if (state.inBlockComment) {
    if (ch === "*" && next === "/") {
      state.inBlockComment = false;
      return col + 1;
    }
    return col;
  }
  if (state.quote !== "") {
    if (ch === "\\" && col + 1 < line.length) return col + 1;
    if (ch === state.quote) state.quote = "";
    return col;
  }
  return null;
}

function stepCodeChar(
  line: string,
  col: number,
  state: {
    quote: string;
    inBlockComment: boolean;
    depth: number;
    foundOpen: boolean;
  },
): number {
  const ch = line[col] ?? "";
  const next = line[col + 1] ?? "";
  if (ch === "/" && next === "/") return line.length;
  if (ch === "/" && next === "*") {
    state.inBlockComment = true;
    return col + 1;
  }
  if (ch === "'" || ch === '"' || ch === "`") {
    state.quote = ch;
    return col;
  }
  if (ch === "/" && isRegexStart(line, col)) {
    return skipJsRegexLiteral(line, col);
  }
  if (ch === "{") {
    state.depth += 1;
    state.foundOpen = true;
  } else if (ch === "}" && state.foundOpen) {
    state.depth -= 1;
  }
  return col;
}

function advanceBlockState(
  line: string,
  state: {
    quote: string;
    inBlockComment: boolean;
    depth: number;
    foundOpen: boolean;
  },
): void {
  for (let col = 0; col < line.length; col += 1) {
    const stepped = stepInsideQuoteComment(line, col, state);
    if (stepped !== null) {
      col = stepped;
      continue;
    }
    col = stepCodeChar(line, col, state);
    if (state.foundOpen && state.depth <= 0) return;
  }
}

export function extractBraceBlock(
  lines: readonly string[],
  startIndex: number,
  maxLines = 240,
): { readonly lines: readonly string[]; readonly endIndex: number } | null {
  const state = {
    quote: "",
    inBlockComment: false,
    depth: 0,
    foundOpen: false,
  };
  const bodyLines: string[] = [];
  const lastIndex = Math.min(lines.length - 1, startIndex + maxLines);
  for (let row = startIndex; row <= lastIndex; row += 1) {
    const line = lines[row] ?? "";
    bodyLines.push(line);
    advanceBlockState(line, state);
    if (state.foundOpen && state.depth <= 0) {
      return { lines: bodyLines, endIndex: row };
    }
  }
  return null;
}

/**
 * Index of the line that ends a Python `def` signature starting at `startIndex`:
 * the first line where every bracket opened since the `def` is closed. A
 * formatter-wrapped signature ends on a later line (often `) -> None:` at the
 * `def` indent); returns `startIndex` when no end is found within 200 lines.
 */
function findPythonSignatureEnd(
  lines: readonly string[],
  startIndex: number,
): number {
  let depth = 0;
  let quote = "";
  const last = Math.min(lines.length - 1, startIndex + 200);
  for (let row = startIndex; row <= last; row += 1) {
    const line = lines[row] ?? "";
    for (let col = 0; col < line.length; col += 1) {
      const ch = line[col] ?? "";
      if (quote !== "") {
        if (ch === "\\") col += 1;
        else if (ch === quote) quote = "";
        continue;
      }
      if (ch === "#") break;
      if (ch === "'" || ch === '"') quote = ch;
      else if (ch === "(" || ch === "[" || ch === "{") depth += 1;
      else if (ch === ")" || ch === "]" || ch === "}") depth -= 1;
    }
    quote = "";
    if (depth <= 0) return row;
  }
  return startIndex;
}

/** The Python triple quote still open after `line`, given the one before it. */
function openTripleQuote(line: string, openBefore: string): string {
  let triple = openBefore;
  let quote = "";
  for (let col = 0; col < line.length; col += 1) {
    const ch = line[col] ?? "";
    const three = line.slice(col, col + 3);
    if (ch === "\\") col += 1;
    else if (triple !== "") {
      if (three !== triple) continue;
      triple = "";
      col += 2;
    } else if (quote !== "") {
      if (ch === quote) quote = "";
    } else if (three === '"""' || three === "'''") {
      triple = three;
      col += 2;
    } else if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "#") break;
  }
  return triple;
}

/**
 * Body lines of the Python block that starts at `bodyIndex`. Dedented text in a
 * triple-quoted string doesn't end the block; it is returned as blank lines up
 * to the closing quote, so string text never counts as code. Returns null when
 * a string is still open at the end of the file.
 */
function readIndentedBody(
  lines: readonly string[],
  bodyIndex: number,
  defIndent: number,
  trackStrings: boolean,
): readonly string[] | null {
  const bodyLines: string[] = [];
  let triple = "";
  let blanking = false;
  for (let row = bodyIndex; row < lines.length; row += 1) {
    const line = lines[row] ?? "";
    const trimmed = line.trim();
    if (triple === "") blanking = false;
    if (trimmed !== "" && (triple !== "" || !trimmed.startsWith("#"))) {
      const indent = line.length - line.trimStart().length;
      if (indent <= defIndent) {
        if (triple === "") return bodyLines;
        blanking = true;
      }
    }
    bodyLines.push(blanking ? "" : line);
    if (trackStrings) triple = openTripleQuote(line, triple);
  }
  return triple === "" ? bodyLines : null;
}

export function extractIndentedBlock(
  lines: readonly string[],
  startIndex: number,
  defIndent: number,
): {
  readonly lines: readonly string[];
  readonly bodyIndex: number;
  readonly endIndex: number;
} {
  const bodyIndex = findPythonSignatureEnd(lines, startIndex) + 1;
  const bodyLines =
    readIndentedBody(lines, bodyIndex, defIndent, true) ??
    readIndentedBody(lines, bodyIndex, defIndent, false) ??
    [];
  return {
    lines: bodyLines,
    bodyIndex,
    endIndex: Math.max(startIndex, bodyIndex + bodyLines.length - 1),
  };
}

export function collectJsHelperPattern(
  lines: readonly string[],
  assertionRe: RegExp,
): RegExp | null {
  const names: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const match =
      /^\s*(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/u.exec(
        lines[i] ?? "",
      );
    if (!match) continue;
    const block = extractBraceBlock(lines, i, 120);
    if (block && assertionRe.test(block.lines.map(maskJsLiterals).join("\n"))) {
      names.push(escapeRegexLiteral(match[1] ?? ""));
    }
  }
  return names.length > 0
    ? new RegExp(`\\b(?:${names.join("|")})\\s*\\(`, "u")
    : null;
}

export function collectPythonHelperPattern(
  lines: readonly string[],
  assertionRe: RegExp,
): RegExp | null {
  const names: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const match =
      /^(\s*)(?:async\s+)?def\s+(?!test_)([A-Za-z_][A-Za-z0-9_]*)\s*\(/u.exec(
        lines[i] ?? "",
      );
    if (!match) continue;
    const indent = (match[1] ?? "").length;
    const block = extractIndentedBlock(lines, i, indent);
    if (assertionRe.test(block.lines.join("\n"))) {
      names.push(escapeRegexLiteral(match[2] ?? ""));
    }
  }
  return names.length > 0
    ? new RegExp(`\\b(?:${names.join("|")})\\s*\\(`, "u")
    : null;
}
