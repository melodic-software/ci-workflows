import type { RatchetMode } from "#shared/kernel/index.ts";

import type { FileContentInput } from "./param-scanner.ts";
import type { WorkflowStructuralFinding } from "./workflow-finding.ts";

const WORKFLOW_FILE_RE = /^\.github\/workflows\/[^/]+\.ya?ml$/u;
const ACTION_FILE_RE = /^\.github\/actions\/.+\/action\.ya?ml$/u;
const IF_LINE_RE = /^([ \t]*(?:-[ \t]+)?)if[ \t]*:([^\r\n]*)$/u;
const KEY_VALUE_LINE_RE =
  /^([ \t]*(?:-[ \t]+)?)([A-Za-z0-9_.-]+)[ \t]*:([^\r\n]*)$/u;
const BLOCK_SCALAR_TAIL_RE = /^[|>][-+]?(?:\s+#.*)?$/u;
const IDENT_CHAR_RE = /^[A-Za-z0-9_]$/u;

function normalizePath(filePath: string): string {
  return filePath.replace(/\\/gu, "/").replace(/^\.\//u, "");
}

const isWorkflowOrAction = (p: string): boolean =>
  WORKFLOW_FILE_RE.test(p) || ACTION_FILE_RE.test(p);

const indentOf = (line: string): number =>
  line.length - line.trimStart().length;

function collectBlockScalar(
  lines: readonly string[],
  startIndex: number,
  parentIndent: number,
): { readonly blockLines: readonly string[]; readonly nextIndex: number } {
  const blockLines: string[] = [];
  let index = startIndex;
  while (index < lines.length) {
    const raw = lines[index] ?? "";
    if (raw.trim().length === 0) {
      blockLines.push("");
      index += 1;
      continue;
    }
    if (indentOf(raw) <= parentIndent) {
      break;
    }
    blockLines.push(raw.trim());
    index += 1;
  }
  return { blockLines, nextIndex: index };
}

function readPlaceholderAt(
  expression: string,
  braceIndex: number,
): { readonly key: string | null; readonly nextIndex: number } {
  if (expression[braceIndex + 1] === "{") {
    return { key: null, nextIndex: braceIndex + 2 };
  }
  let digitEnd = braceIndex + 1;
  while (digitEnd < expression.length) {
    const d = expression[digitEnd] ?? "";
    if (d < "0" || d > "9") break;
    digitEnd += 1;
  }
  if (digitEnd > braceIndex + 1 && expression[digitEnd] === "}") {
    return {
      key: expression.slice(braceIndex + 1, digitEnd),
      nextIndex: digitEnd + 1,
    };
  }
  return { key: null, nextIndex: braceIndex + 1 };
}

function stepTemplateChar(
  expression: string,
  cursor: number,
  placeholders: Set<string>,
): { readonly done: boolean; readonly nextIndex: number } {
  const ch = expression[cursor] ?? "";
  if (ch === "'") {
    const escaped = expression[cursor + 1] === "'";
    return { done: !escaped, nextIndex: cursor + (escaped ? 2 : 1) };
  }
  if (ch === "{") {
    const parsed = readPlaceholderAt(expression, cursor);
    if (parsed.key !== null) placeholders.add(parsed.key);
    return { done: false, nextIndex: parsed.nextIndex };
  }
  const escapedClose = ch === "}" && expression[cursor + 1] === "}";
  return { done: false, nextIndex: cursor + (escapedClose ? 2 : 1) };
}

function scanSingleQuotedTemplate(
  expression: string,
  openQuoteIndex: number,
): { readonly placeholderCount: number; readonly nextIndex: number } {
  const placeholders = new Set<string>();
  let cursor = openQuoteIndex + 1;
  while (cursor < expression.length) {
    const step = stepTemplateChar(expression, cursor, placeholders);
    cursor = step.nextIndex;
    if (step.done) {
      return { placeholderCount: placeholders.size, nextIndex: cursor };
    }
  }
  return { placeholderCount: placeholders.size, nextIndex: expression.length };
}

function skipSingleQuotedString(
  expression: string,
  openQuoteIndex: number,
): number {
  let cursor = openQuoteIndex + 1;
  while (cursor < expression.length) {
    if (expression[cursor] === "'") {
      if (expression[cursor + 1] !== "'") return cursor + 1;
      cursor += 2;
      continue;
    }
    cursor += 1;
  }
  return expression.length;
}

function skipDoubleQuotedString(text: string, openQuoteIndex: number): number {
  let cursor = openQuoteIndex + 1;
  while (cursor < text.length) {
    const ch = text[cursor] ?? "";
    if (ch === "\\") {
      cursor += 2;
      continue;
    }
    if (ch === '"') return cursor + 1;
    cursor += 1;
  }
  return text.length;
}

function stripYamlTrailingComment(raw: string): string {
  let cursor = 0;
  while (cursor < raw.length) {
    const ch = raw[cursor] ?? "";
    if (ch === "'") {
      cursor = skipSingleQuotedString(raw, cursor);
      continue;
    }
    if (ch === '"') {
      cursor = skipDoubleQuotedString(raw, cursor);
      continue;
    }
    if (ch === "#" && (cursor === 0 || /\s/u.test(raw[cursor - 1] ?? ""))) {
      return raw.slice(0, cursor).trimEnd();
    }
    cursor += 1;
  }
  return raw;
}

function decodeYamlSingleQuoted(raw: string): string | null {
  const end = skipSingleQuotedString(raw, 0);
  if (end <= 1 || raw[end - 1] !== "'") return null;
  const trailing = raw.slice(end).trim();
  if (trailing.length > 0 && !trailing.startsWith("#")) return null;
  return raw.slice(1, end - 1).replaceAll("''", "'");
}

function decodeYamlDoubleQuoted(raw: string): string | null {
  const end = skipDoubleQuotedString(raw, 0);
  if (end <= 1 || raw[end - 1] !== '"') return null;
  const trailing = raw.slice(end).trim();
  if (trailing.length > 0 && !trailing.startsWith("#")) return null;
  return raw.slice(1, end - 1).replace(/\\(["\\])/gu, "$1");
}

function decodeYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("'")) {
    return decodeYamlSingleQuoted(trimmed) ?? stripYamlTrailingComment(trimmed);
  }
  if (trimmed.startsWith('"')) {
    return decodeYamlDoubleQuoted(trimmed) ?? stripYamlTrailingComment(trimmed);
  }
  return stripYamlTrailingComment(trimmed);
}

function skipSpaces(
  expression: string,
  start: number,
  includeNewlines: boolean,
): number {
  let probe = start;
  while (probe < expression.length) {
    const ch = expression[probe] ?? "";
    const isSpace =
      ch === " " ||
      ch === "\t" ||
      (includeNewlines && (ch === "\r" || ch === "\n"));
    if (!isSpace) break;
    probe += 1;
  }
  return probe;
}

function matchFormatCallOpenParen(expression: string, cursor: number): number {
  const prev = cursor > 0 ? (expression[cursor - 1] ?? "") : "";
  if (IDENT_CHAR_RE.test(prev)) return -1;
  if (expression.slice(cursor, cursor + 6).toLowerCase() !== "format") {
    return -1;
  }
  if (IDENT_CHAR_RE.test(expression[cursor + 6] ?? "")) return -1;
  const openParen = skipSpaces(expression, cursor + 6, false);
  return expression[openParen] === "(" ? openParen : -1;
}

export function maxFormatPlaceholdersInExpression(expression: string): number {
  let maxPlaceholders = 0;
  let cursor = 0;
  while (cursor < expression.length) {
    if (expression[cursor] === "'") {
      cursor = skipSingleQuotedString(expression, cursor);
      continue;
    }
    const openParen = matchFormatCallOpenParen(expression, cursor);
    if (openParen < 0) {
      cursor += 1;
      continue;
    }
    const argStart = skipSpaces(expression, openParen + 1, true);
    if (expression[argStart] === "'") {
      const scanned = scanSingleQuotedTemplate(expression, argStart);
      if (scanned.placeholderCount > maxPlaceholders) {
        maxPlaceholders = scanned.placeholderCount;
      }
      cursor = scanned.nextIndex;
    } else {
      cursor = argStart;
    }
  }
  return maxPlaceholders;
}

function readIfExpression(
  lines: readonly string[],
  lineIndex: number,
  keyIndent: number,
  tail: string,
): { readonly expression: string; readonly nextIndex: number } {
  const collected = collectBlockScalar(lines, lineIndex + 1, keyIndent);
  if (BLOCK_SCALAR_TAIL_RE.test(tail)) {
    return {
      expression: collected.blockLines.join(" "),
      nextIndex: collected.nextIndex,
    };
  }
  if (collected.blockLines.length > 0) {
    const joined = `${tail} ${collected.blockLines.join(" ")}`.trim();
    return {
      expression: decodeYamlScalar(joined),
      nextIndex: collected.nextIndex,
    };
  }
  return { expression: decodeYamlScalar(tail), nextIndex: lineIndex + 1 };
}

function skipNonIfBlockScalar(
  lines: readonly string[],
  lineIndex: number,
  line: string,
): number {
  const kvMatch = KEY_VALUE_LINE_RE.exec(line);
  if (!kvMatch) return lineIndex;
  const tail = (kvMatch[3] ?? "").trim();
  if (!BLOCK_SCALAR_TAIL_RE.test(tail)) return lineIndex;
  const keyIndent = kvMatch[1]?.length ?? 0;
  const skipped = collectBlockScalar(lines, lineIndex + 1, keyIndent);
  return skipped.nextIndex - 1;
}

function scanWorkflowFileForFormatPacking(
  normalized: string,
  content: string,
  severity: "error" | "warning",
): readonly WorkflowStructuralFinding[] {
  const findings: WorkflowStructuralFinding[] = [];
  const lines = content.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const ifMatch = IF_LINE_RE.exec(line);
    if (!ifMatch) {
      i = skipNonIfBlockScalar(lines, i, line);
      continue;
    }
    const { expression, nextIndex } = readIfExpression(
      lines,
      i,
      ifMatch[1]?.length ?? 0,
      (ifMatch[2] ?? "").trim(),
    );
    const placeholderCount = maxFormatPlaceholdersInExpression(expression);
    if (placeholderCount >= 2) {
      findings.push(
        Object.freeze({
          rule: "ban-if-format-packing",
          severity,
          file: normalized,
          line: i + 1,
          actual: placeholderCount,
          limit: 1,
          name: "if",
          message: `if: expression packs ${String(placeholderCount)} values into format(...) to bypass max-if-operators; move condition evaluation into a typed gate job or flat boolean step outputs.`,
        }),
      );
    }
    i = nextIndex - 1;
  }
  return findings;
}

export function evaluateIfFormatPacking(
  files: readonly FileContentInput[],
  mode: RatchetMode = "error",
): readonly WorkflowStructuralFinding[] {
  if (mode === "off") return [];
  const severity: "error" | "warning" = mode === "warn" ? "warning" : "error";
  const findings: WorkflowStructuralFinding[] = [];
  for (const file of files) {
    const normalized = normalizePath(file.path);
    if (!isWorkflowOrAction(normalized)) continue;
    findings.push(
      ...scanWorkflowFileForFormatPacking(normalized, file.content, severity),
    );
  }
  return findings;
}
