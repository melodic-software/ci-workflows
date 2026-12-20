/**
 * Test block extractors and helper assertion scanners for `cant-fail-scanner.ts`.
 * Zero filesystem, process, or network imports.
 */

import {
  isRegexStart,
  maskJsLiterals,
  skipJsRegexLiteral,
} from "./cant-fail-patterns.ts";
import { blockAssertionReader, type PythonLayout } from "./cant-fail-python.ts";

function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function stepInsideQuoteComment(
  line: string,
  col: number,
  state: BraceBlockState,
): number | null {
  const ch = line[col] ?? "";
  const next = line[col + 1] ?? "";
  if (state.inBlockComment) {
    if (state.mode === "powershell") {
      if (ch === "#" && next === ">") {
        state.inBlockComment = false;
        return col + 1;
      }
      return col;
    }
    if (ch === "*" && next === "/") {
      state.inBlockComment = false;
      return col + 1;
    }
    return col;
  }
  if (state.quote !== "") {
    if (state.mode === "powershell") {
      if (state.quote === '"' && ch === "`" && col + 1 < line.length) {
        return col + 1;
      }
      if (state.quote === "'" && ch === "'" && next === "'") {
        return col + 1;
      }
      if (ch === state.quote) state.quote = "";
      return col;
    }
    if (ch === "\\" && col + 1 < line.length) return col + 1;
    if (ch === state.quote) state.quote = "";
    return col;
  }
  return null;
}

export type BraceBlockMode =
  "default" | "js-callback" | "js-function" | "powershell";

interface BraceBlockState {
  quote: string;
  inBlockComment: boolean;
  depth: number;
  foundOpen: boolean;
  mode: BraceBlockMode;
  preBodyBraceDepth: number;
  callParenDepth: number;
  sawCallParen: boolean;
  sawArrow: boolean;
  sawFunction: boolean;
  fnParenDepth: number;
  sawFnParen: boolean;
  sawFunctionParamsClose: boolean;
  callClosedWithoutBody: boolean;
}

function isIdentChar(ch: string): boolean {
  return /[A-Za-z0-9_$]/u.test(ch);
}

function matchesKeywordAt(line: string, col: number, word: string): boolean {
  if (!line.startsWith(word, col)) return false;
  const prev = col > 0 ? (line[col - 1] ?? "") : "";
  const next = line[col + word.length] ?? "";
  return !isIdentChar(prev) && !isIdentChar(next);
}

function stepJsPreBodyChar(
  line: string,
  col: number,
  state: BraceBlockState,
): number {
  const ch = line[col] ?? "";
  const next = line[col + 1] ?? "";
  if (ch === "(") {
    state.callParenDepth += 1;
    state.sawCallParen = true;
    if (state.sawFunction && state.preBodyBraceDepth === 0) {
      state.fnParenDepth += 1;
      state.sawFnParen = true;
    }
    return col;
  }
  if (ch === ")") {
    if (state.callParenDepth > 0) state.callParenDepth -= 1;
    if (state.sawFunction && state.preBodyBraceDepth === 0) {
      if (state.fnParenDepth > 0) state.fnParenDepth -= 1;
      if (state.fnParenDepth === 0 && state.sawFnParen) {
        state.sawFunctionParamsClose = true;
      }
    }
    if (
      state.mode === "js-callback" &&
      state.sawCallParen &&
      state.callParenDepth === 0
    ) {
      state.callClosedWithoutBody = true;
    }
    return col;
  }
  if (
    state.mode === "js-callback" &&
    state.preBodyBraceDepth === 0 &&
    ch === ","
  ) {
    state.sawArrow = false;
    state.sawFunction = false;
    state.fnParenDepth = 0;
    state.sawFnParen = false;
    state.sawFunctionParamsClose = false;
    return col;
  }
  if (
    state.mode === "js-callback" &&
    state.preBodyBraceDepth === 0 &&
    ch === "=" &&
    next === ">"
  ) {
    state.sawArrow = true;
    return col + 1;
  }
  if (
    state.mode === "js-callback" &&
    state.preBodyBraceDepth === 0 &&
    matchesKeywordAt(line, col, "function")
  ) {
    state.sawFunction = true;
    state.fnParenDepth = 0;
    state.sawFnParen = false;
    state.sawFunctionParamsClose = false;
    return col + "function".length - 1;
  }
  if (ch === "{") {
    const readyForCallbackBody =
      state.mode === "js-callback" &&
      state.preBodyBraceDepth === 0 &&
      (state.sawArrow || state.sawFunctionParamsClose);
    const readyForFunctionBody =
      state.mode === "js-function" &&
      state.sawCallParen &&
      state.callParenDepth === 0;
    if (readyForCallbackBody || readyForFunctionBody) {
      state.depth = 1;
      state.foundOpen = true;
    } else {
      state.preBodyBraceDepth += 1;
    }
    return col;
  }
  if (ch === "}" && state.preBodyBraceDepth > 0) {
    state.preBodyBraceDepth -= 1;
  }
  return col;
}

function isPowerShellTokenStart(line: string, col: number): boolean {
  if (col === 0) return true;
  return /[\s;(){}|,=]/u.test(line[col - 1] ?? "");
}

function stepPowerShellCodeChar(
  line: string,
  col: number,
  state: BraceBlockState,
): number {
  const ch = line[col] ?? "";
  const next = line[col + 1] ?? "";
  if (ch === "<" && next === "#" && isPowerShellTokenStart(line, col)) {
    state.inBlockComment = true;
    return col + 1;
  }
  if (ch === "#" && isPowerShellTokenStart(line, col)) return line.length;
  if (ch === "`") {
    if (line.slice(col + 1).trim().length === 0) return line.length;
    return col + 1;
  }
  if (ch === "'" || ch === '"') {
    state.quote = ch;
    return col;
  }
  if (ch === "{") {
    state.depth += 1;
    state.foundOpen = true;
  } else if (ch === "}" && state.foundOpen) {
    state.depth -= 1;
  }
  return col;
}

function stepCodeChar(
  line: string,
  col: number,
  state: BraceBlockState,
): number {
  if (state.mode === "powershell") {
    return stepPowerShellCodeChar(line, col, state);
  }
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
  if (!state.foundOpen && state.mode !== "default") {
    return stepJsPreBodyChar(line, col, state);
  }
  if (ch === "{") {
    state.depth += 1;
    state.foundOpen = true;
  } else if (ch === "}" && state.foundOpen) {
    state.depth -= 1;
  }
  return col;
}

function advanceBlockState(line: string, state: BraceBlockState): void {
  for (let col = 0; col < line.length; col += 1) {
    const stepped = stepInsideQuoteComment(line, col, state);
    if (stepped !== null) {
      col = stepped;
      continue;
    }
    col = stepCodeChar(line, col, state);
    if (state.callClosedWithoutBody) return;
    if (state.foundOpen && state.depth <= 0) return;
  }
}

export function extractBraceBlock(
  lines: readonly string[],
  startIndex: number,
  maxLines = 240,
  mode: BraceBlockMode = "default",
): { readonly lines: readonly string[]; readonly endIndex: number } | null {
  const state: BraceBlockState = {
    quote: "",
    inBlockComment: false,
    depth: 0,
    foundOpen: false,
    mode,
    preBodyBraceDepth: 0,
    callParenDepth: 0,
    sawCallParen: false,
    sawArrow: false,
    sawFunction: false,
    fnParenDepth: 0,
    sawFnParen: false,
    sawFunctionParamsClose: false,
    callClosedWithoutBody: false,
  };
  const bodyLines: string[] = [];
  const lastIndex = Math.min(lines.length - 1, startIndex + maxLines);
  for (let row = startIndex; row <= lastIndex; row += 1) {
    const line = lines[row] ?? "";
    bodyLines.push(line);
    advanceBlockState(line, state);
    if (state.callClosedWithoutBody) return null;
    if (state.foundOpen && state.depth <= 0) {
      return { lines: bodyLines, endIndex: row };
    }
  }
  return null;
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
    const block = extractBraceBlock(lines, i, 120, "js-function");
    if (block && assertionRe.test(block.lines.map(maskJsLiterals).join("\n"))) {
      names.push(escapeRegexLiteral(match[1] ?? ""));
    }
  }
  return names.length > 0
    ? new RegExp(`\\b(?:${names.join("|")})\\s*\\(`, "u")
    : null;
}

export function collectPythonHelperPattern(
  layout: PythonLayout,
  assertionRe: RegExp,
): RegExp | null {
  const names: string[] = [];
  const blockAsserts = blockAssertionReader(layout, assertionRe);
  for (let i = 0; i < layout.lines.length; i += 1) {
    const match =
      /^(\s*)(?:async\s+)?def\s+(?!test_)([A-Za-z_][A-Za-z0-9_]*)\s*\(/u.exec(
        layout.lines[i] ?? "",
      );
    if (!match) continue;
    const indent = (match[1] ?? "").length;
    if (blockAsserts(i, indent)) {
      names.push(escapeRegexLiteral(match[2] ?? ""));
    }
  }
  return names.length > 0
    ? new RegExp(`\\b(?:${names.join("|")})\\s*\\(`, "u")
    : null;
}
