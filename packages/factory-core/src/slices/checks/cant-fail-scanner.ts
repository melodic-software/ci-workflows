/**
 * Pure-TS static scanner detecting tautological and zero-assertion ("can't-fail") tests.
 * Zero filesystem, process, or network imports.
 */

import type { FileContentInput } from "./ratchet-scanners.ts";

const SKIP_SCAN_PATH_RE =
  /(?:^|\/)(?:node_modules|vendor|fixtures|testdata|__snapshots__)\//u;
const JS_TS_TEST_FILE_RE = /(?:^|\/)[^/]+\.(?:test|spec)\.[cm]?[jt]sx?$/u;
const PY_TEST_FILE_RE = /(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/u;

const ASSERTION_SIGNAL_RE =
  /\b(?:assert[A-Za-z0-9_]*|expect[A-Za-z0-9_]*|should|verify[A-Za-z0-9_]*|t\.assert|t\.test|fail)\b|\bthrow\s+new\s+/u;
const PY_ASSERTION_SIGNAL_RE =
  /\b(?:assert|pytest\.raises|pytest\.fail|self\.assert[A-Za-z0-9_]*|self\.fail|fail)\b/u;
const REGEX_PRECEDER_RE =
  /(?:^|[([,=:!?&|;{}~+-]|\b(?:return|throw|case))\s*$/u;

export interface CantFailTestFinding {
  readonly rule: "cant-fail-test";
  readonly severity: "error" | "warning";
  readonly file: string;
  readonly line: number;
  readonly actual: number;
  readonly name: string;
  readonly kind: "self-comparison" | "constant-truthy" | "zero-assertions";
  readonly message: string;
}

function normalizePath(filePath: string): string {
  return filePath.replaceAll("\\", "/").replace(/^\.\//u, "");
}

function makeFinding(
  params: Omit<CantFailTestFinding, "rule" | "actual">,
): CantFailTestFinding {
  return Object.freeze({
    rule: "cant-fail-test" as const,
    actual: 1,
    ...params,
  });
}

function hashText(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

function maskJsStringsAndComments(line: string): string {
  let out = "";
  let quote = "";
  let buf = "";
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] ?? "";
    const next = line[i + 1] ?? "";
    if (quote !== "") {
      if (ch === "\\" && i + 1 < line.length) {
        buf += ch + next;
        i += 1;
      } else if (ch === quote) {
        out += `__str_${hashText(buf)}__`;
        quote = "";
        buf = "";
      } else {
        buf += ch;
      }
      continue;
    }
    if (ch === "/" && next === "/") break;
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      buf = "";
    } else {
      out += ch;
    }
  }
  return out;
}

function skipRegexLiteral(line: string, startCol: number): number {
  let inClass = false;
  for (let col = startCol + 1; col < line.length; col += 1) {
    const ch = line[col] ?? "";
    if (ch === "\\" && col + 1 < line.length) {
      col += 1;
      continue;
    }
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) return col;
  }
  return startCol;
}

function extractBraceBlock(
  lines: readonly string[],
  startLine: number,
  openBraceCol: number,
  maxLines = 400,
): { readonly body: string; readonly endLine: number } | null {
  let depth = 1;
  let quote = "";
  let inBlockComment = false;
  let body = "";
  const limit = Math.min(lines.length - 1, startLine + maxLines);
  for (let row = startLine; row <= limit; row += 1) {
    const line = lines[row] ?? "";
    const colStart = row === startLine ? openBraceCol + 1 : 0;
    if (row > startLine) body += "\n";
    for (let col = colStart; col < line.length; col += 1) {
      const ch = line[col] ?? "";
      const next = line[col + 1] ?? "";
      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          col += 1;
        }
        continue;
      }
      if (quote !== "") {
        if (ch === "\\" && col + 1 < line.length) col += 1;
        else if (ch === quote) quote = "";
        continue;
      }
      if (ch === "/" && next === "/") break;
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        col += 1;
        continue;
      }
      if (ch === "/" && REGEX_PRECEDER_RE.test(line.slice(colStart, col))) {
        const endCol = skipRegexLiteral(line, col);
        if (endCol > col) {
          col = endCol;
          continue;
        }
      }
      if (ch === "'" || ch === '"' || ch === "`") {
        quote = ch;
      } else if (ch === "{") {
        depth += 1;
        body += ch;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) return { body, endLine: row };
        body += ch;
      } else {
        body += ch;
      }
    }
  }
  return null;
}

function collectJsAssertingHelpers(
  lines: readonly string[],
): ReadonlySet<string> {
  const helpers = new Set<string>();
  const fnRe =
    /^\s*(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\([^)]*\)\s*\{/u;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const match = fnRe.exec(line);
    if (!match) continue;
    const openCol = line.indexOf("{", match.index + match[0].length - 1);
    const block = openCol >= 0 ? extractBraceBlock(lines, i, openCol) : null;
    if (block && ASSERTION_SIGNAL_RE.test(block.body)) {
      helpers.add(match[1] ?? "");
    }
  }
  return helpers;
}

function hasHelperCall(body: string, helpers: ReadonlySet<string>): boolean {
  for (const helper of helpers) {
    if (new RegExp(`\\b${helper}\\s*\\(`, "u").test(body)) return true;
  }
  return false;
}

function scanJsTsCantFailTests(
  file: string,
  content: string,
  severity: "error" | "warning",
  findings: CantFailTestFinding[],
): void {
  const lines = content.split(/\r?\n/u);
  const assertingHelpers = collectJsAssertingHelpers(lines);
  const selfAssertRe =
    /\bassert\.(?:strictEqual|equal|deepStrictEqual|deepEqual)\(\s*([^,()]+?)\s*,\s*([^,()]+?)\s*(?:,|\))/gu;
  const selfExpectRe =
    /\bexpect\(\s*([^()]+?)\s*\)\.(?:toBe|toEqual|toStrictEqual)\(\s*([^()]+?)\s*\)/gu;
  const constTruthyRe =
    /\bassert(?:\.ok)?\(\s*(?:true|1)\s*(?:,|\))|\bexpect\(\s*true\s*\)\.toBeTruthy\(\s*\)|\bexpect\(\s*false\s*\)\.toBeFalsy\(\s*\)/gu;
  const testStartRe =
    /^\s*(?:test|it)(?:\.(?:only|concurrent))?\(\s*(["'`])((?:\\.|(?!\1).)*)\1\s*,\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>\s*\{/u;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i] ?? "";
    const code = maskJsStringsAndComments(rawLine);
    const line = i + 1;
    for (const m of code.matchAll(selfAssertRe)) {
      const lhs = (m[1] ?? "").trim();
      if (lhs !== "" && lhs === (m[2] ?? "").trim()) {
        findings.push(
          makeFinding({
            severity,
            file,
            line,
            name: `self-comparison:${lhs}`,
            kind: "self-comparison",
            message: `tautological self-comparison assertion comparing "${lhs}" to itself`,
          }),
        );
      }
    }
    for (const m of code.matchAll(selfExpectRe)) {
      const lhs = (m[1] ?? "").trim();
      if (lhs !== "" && lhs === (m[2] ?? "").trim()) {
        findings.push(
          makeFinding({
            severity,
            file,
            line,
            name: `self-comparison:${lhs}`,
            kind: "self-comparison",
            message: `tautological self-comparison expectation comparing "${lhs}" to itself`,
          }),
        );
      }
    }
    constTruthyRe.lastIndex = 0;
    if (constTruthyRe.test(code)) {
      findings.push(
        makeFinding({
          severity,
          file,
          line,
          name: `constant-truthy:${String(line)}`,
          kind: "constant-truthy",
          message: "tautological constant-truthy assertion cannot fail",
        }),
      );
    }
    const testMatch = testStartRe.exec(rawLine);
    if (testMatch) {
      const openCol = rawLine.indexOf(
        "{",
        testMatch.index + testMatch[0].length - 1,
      );
      const block = openCol >= 0 ? extractBraceBlock(lines, i, openCol) : null;
      if (
        block &&
        !ASSERTION_SIGNAL_RE.test(block.body) &&
        !hasHelperCall(block.body, assertingHelpers)
      ) {
        const testName = testMatch[2] ?? "unnamed";
        findings.push(
          makeFinding({
            severity,
            file,
            line,
            name: `zero-assertions:${testName}`,
            kind: "zero-assertions",
            message: `test "${testName}" contains no assertions`,
          }),
        );
      }
    }
  }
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

function collectPythonBlock(
  lines: readonly string[],
  startLine: number,
  defIndent: number,
): string {
  const bodyLines: string[] = [];
  for (
    let j = findPythonSignatureEnd(lines, startLine) + 1;
    j < lines.length;
    j += 1
  ) {
    const nextLine = lines[j] ?? "";
    if (nextLine.trim() === "") continue;
    const indent = (/^(\s*)/u.exec(nextLine)?.[1] ?? "").length;
    if (indent <= defIndent) break;
    bodyLines.push(nextLine);
  }
  return bodyLines.join("\n");
}

function scanPythonCantFailTests(
  file: string,
  content: string,
  severity: "error" | "warning",
  findings: CantFailTestFinding[],
): void {
  const lines = content.split(/\r?\n/u);
  const pySelfRe =
    /^\s*assert\s+([A-Za-z0-9_.'"-]+)\s*==\s*([A-Za-z0-9_.'"-]+)\s*(?:,|#|$)/u;
  const pyTrueRe = /^\s*assert\s+True\s*(?:,|#|$)/u;
  const pyAnyDefRe = /^(\s*)(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/u;
  const assertingHelpers = new Set<string>();
  for (let i = 0; i < lines.length; i += 1) {
    const m = pyAnyDefRe.exec(lines[i] ?? "");
    const fnName = m?.[2] ?? "";
    if (!m || fnName.startsWith("test_")) continue;
    const body = collectPythonBlock(lines, i, (m[1] ?? "").length);
    if (PY_ASSERTION_SIGNAL_RE.test(body)) assertingHelpers.add(fnName);
  }

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i] ?? "";
    const line = i + 1;
    const selfMatch = pySelfRe.exec(rawLine);
    if (selfMatch && selfMatch[1] === selfMatch[2]) {
      const expr = selfMatch[1] ?? "";
      findings.push(
        makeFinding({
          severity,
          file,
          line,
          name: `self-comparison:${expr}`,
          kind: "self-comparison",
          message: `tautological Python assertion comparing "${expr}" to itself`,
        }),
      );
    } else if (pyTrueRe.test(rawLine)) {
      findings.push(
        makeFinding({
          severity,
          file,
          line,
          name: `constant-truthy:${String(line)}`,
          kind: "constant-truthy",
          message: "tautological `assert True` cannot fail",
        }),
      );
    }
    const defMatch = pyAnyDefRe.exec(rawLine);
    const fnName = defMatch?.[2] ?? "";
    if (defMatch && fnName.startsWith("test_")) {
      const body = collectPythonBlock(lines, i, (defMatch[1] ?? "").length);
      if (
        body.length > 0 &&
        !PY_ASSERTION_SIGNAL_RE.test(body) &&
        !hasHelperCall(body, assertingHelpers)
      ) {
        findings.push(
          makeFinding({
            severity,
            file,
            line,
            name: `zero-assertions:${fnName}`,
            kind: "zero-assertions",
            message: `Python test "${fnName}" contains no assertions`,
          }),
        );
      }
    }
  }
}

/**
 * Static scanner detecting tautological and zero-assertion ("can't-fail") tests.
 */
export function evaluateCantFailTests(
  files: readonly FileContentInput[],
  mode: "off" | "warn" | "error" = "error",
): readonly CantFailTestFinding[] {
  if (mode === "off") return Object.freeze([]);
  const severity: "error" | "warning" = mode === "warn" ? "warning" : "error";
  const findings: CantFailTestFinding[] = [];
  for (const file of files) {
    const normalized = normalizePath(file.path);
    if (SKIP_SCAN_PATH_RE.test(normalized)) continue;
    if (JS_TS_TEST_FILE_RE.test(normalized)) {
      scanJsTsCantFailTests(normalized, file.content, severity, findings);
    } else if (PY_TEST_FILE_RE.test(normalized)) {
      scanPythonCantFailTests(normalized, file.content, severity, findings);
    }
  }
  return Object.freeze(findings);
}
