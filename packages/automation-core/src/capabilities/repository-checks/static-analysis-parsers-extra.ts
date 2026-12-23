/**
 * Pure-TS parsers normalizing CLI output for `ty`, `hadolint`, `yamllint`, and `tombi`
 * into the uniform static-analysis finding shape. Zero filesystem, process, or network imports.
 */

import {
  normalizeFindingPath,
  type StaticAnalysisFinding,
} from "./static-analysis-parsers.ts";

function safeJsonParse(text: string): unknown {
  const trimmed = String(text || "").trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const startIdx = trimmed.search(/[{[]/u);
    if (startIdx > 0) {
      try {
        return JSON.parse(trimmed.slice(startIdx));
      } catch {
        return null;
      }
    }
    return null;
  }
}

const GOLANGCI_RULE_PREFIX = /^[A-Za-z][\w-]*(?=: )/u;

function golangciRuleCode(linter: string, text: string): string {
  const rule = GOLANGCI_RULE_PREFIX.exec(text)?.[0];
  return rule === undefined ? linter : `${linter}/${rule}`;
}

function toGolangciFinding(
  issue: unknown,
  rootDir: string,
): StaticAnalysisFinding | null {
  if (!issue || typeof issue !== "object") return null;
  const row = issue as {
    FromLinter?: string;
    Text?: string;
    Pos?: { Filename?: string; Line?: number };
    SourceLines?: readonly unknown[];
  };
  const rawLine = row.Pos?.Line;
  const line = typeof rawLine === "number" && rawLine > 0 ? rawLine : undefined;
  const linter = String(row.FromLinter || "golangci");
  const message = String(row.Text || `${linter} diagnostic`);
  const sourceLine = String(row.SourceLines?.[0] ?? "").trim();
  return Object.freeze({
    tool: "golangci" as const,
    file: normalizeFindingPath(String(row.Pos?.Filename || "unknown"), rootDir),
    ...(line === undefined ? {} : { line }),
    code: golangciRuleCode(linter, message),
    message,
    ...(sourceLine === "" ? {} : { sourceLine }),
  });
}

/**
 * Parse `golangci-lint run --show-stats=false --output.json.path stdout` JSON output.
 */
export function parseGolangciJsonFindings(
  jsonText: string,
  rootDir = "",
): readonly StaticAnalysisFinding[] {
  const parsed = safeJsonParse(jsonText);
  if (!parsed || typeof parsed !== "object") return Object.freeze([]);
  const obj = parsed as { Issues?: unknown; issues?: unknown };
  const issues = obj.Issues ?? obj.issues;
  if (!Array.isArray(issues)) return Object.freeze([]);
  const findings: StaticAnalysisFinding[] = [];
  for (const issue of issues) {
    const finding = toGolangciFinding(issue, rootDir);
    if (finding) findings.push(finding);
  }
  return Object.freeze(findings);
}

function splitFileLineColPrefix(prefix: string): {
  readonly file: string;
  readonly line: number;
} | null {
  const lastColon = prefix.lastIndexOf(":");
  if (lastColon <= 0) return null;
  const colStr = prefix.slice(lastColon + 1);
  if (!/^\d+$/u.test(colStr)) return null;
  const prevColon = prefix.lastIndexOf(":", lastColon - 1);
  if (prevColon <= 0) return null;
  const lineStr = prefix.slice(prevColon + 1, lastColon);
  if (!/^\d+$/u.test(lineStr)) return null;
  const file = prefix.slice(0, prevColon);
  if (file.length === 0) return null;
  return { file, line: Number.parseInt(lineStr, 10) };
}

function parseTyConciseLine(trimmed: string): {
  readonly file: string;
  readonly line: number;
  readonly code: string;
  readonly message: string;
} | null {
  const marker = /:[ \t]+(?:error|warning)\[/u.exec(trimmed);
  if (!marker) return null;
  const loc = splitFileLineColPrefix(trimmed.slice(0, marker.index));
  if (!loc) return null;
  const codeStart = marker.index + marker[0].length;
  const codeEnd = trimmed.indexOf("]", codeStart);
  if (codeEnd <= codeStart) return null;
  const afterBracket = trimmed.slice(codeEnd + 1);
  if (
    afterBracket.length === 0 ||
    (afterBracket[0] !== " " && afterBracket[0] !== "\t")
  ) {
    return null;
  }
  const message = afterBracket.trim();
  if (message.length === 0) return null;
  return {
    file: loc.file,
    line: loc.line,
    code: trimmed.slice(codeStart, codeEnd).trim(),
    message,
  };
}

/**
 * Parse `ty check --output-format concise` lines (`path:line:col: error[code] msg`).
 */
export function parseTyConciseFindings(
  text: string,
  rootDir = "",
): readonly StaticAnalysisFinding[] {
  const findings: StaticAnalysisFinding[] = [];
  for (const rawLine of String(text || "").split(/\r?\n/u)) {
    const parsed = parseTyConciseLine(rawLine.trim());
    if (!parsed) continue;
    findings.push(
      Object.freeze({
        tool: "ty" as const,
        file: normalizeFindingPath(parsed.file, rootDir),
        ...(Number.isInteger(parsed.line) && parsed.line > 0
          ? { line: parsed.line }
          : {}),
        code: parsed.code || "ty",
        message: parsed.message || "ty diagnostic",
      }),
    );
  }
  return Object.freeze(findings);
}

/**
 * Parse `hadolint -f json` array output into normalized findings.
 */
export function parseHadolintJsonFindings(
  jsonText: string,
  rootDir = "",
): readonly StaticAnalysisFinding[] {
  const parsed = safeJsonParse(jsonText);
  if (!Array.isArray(parsed)) return Object.freeze([]);
  const findings: StaticAnalysisFinding[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const row = item as {
      file?: string;
      line?: number;
      code?: string;
      message?: string;
    };
    const line =
      typeof row.line === "number" && row.line > 0 ? row.line : undefined;
    findings.push(
      Object.freeze({
        tool: "hadolint" as const,
        file: normalizeFindingPath(String(row.file || "Dockerfile"), rootDir),
        ...(line === undefined ? {} : { line }),
        code: String(row.code || "hadolint"),
        message: String(row.message || row.code || "hadolint diagnostic"),
      }),
    );
  }
  return Object.freeze(findings);
}

function parseYamllintParsableLine(trimmed: string): {
  readonly file: string;
  readonly line: number;
  readonly code: string;
  readonly message: string;
} | null {
  const marker = /:[ \t]+\[(?:error|warning)\]/u.exec(trimmed);
  if (!marker) return null;
  const loc = splitFileLineColPrefix(trimmed.slice(0, marker.index));
  if (!loc) return null;
  const afterLevel = trimmed.slice(marker.index + marker[0].length);
  if (
    afterLevel.length === 0 ||
    (afterLevel[0] !== " " && afterLevel[0] !== "\t")
  ) {
    return null;
  }
  const body = afterLevel.trim();
  if (!body.endsWith(")")) return null;
  const openParen = body.lastIndexOf("(");
  if (openParen <= 0) return null;
  const code = body.slice(openParen + 1, -1).trim();
  if (code.length === 0 || code.includes(")")) return null;
  const beforeParen = body.slice(0, openParen);
  if (
    beforeParen.length === 0 ||
    (beforeParen[beforeParen.length - 1] !== " " &&
      beforeParen[beforeParen.length - 1] !== "\t")
  ) {
    return null;
  }
  const message = beforeParen.trim();
  if (message.length === 0) return null;
  return { file: loc.file, line: loc.line, code, message };
}

function extractTombiTitleCode(rawLine: string): string | undefined {
  const marker = /title=tombi[ \t]+\(/u.exec(rawLine);
  if (!marker) return undefined;
  const start = marker.index + marker[0].length;
  const closeIdx = rawLine.indexOf(")", start);
  if (closeIdx <= start) return undefined;
  const code = rawLine.slice(start, closeIdx).trim();
  return code.length > 0 ? code : undefined;
}

/**
 * Parse `yamllint -f parsable` lines (`path:line:col: [level] msg (rule)`).
 */
export function parseYamllintParsableFindings(
  text: string,
  rootDir = "",
): readonly StaticAnalysisFinding[] {
  const findings: StaticAnalysisFinding[] = [];
  for (const rawLine of String(text || "").split(/\r?\n/u)) {
    const parsed = parseYamllintParsableLine(rawLine.trim());
    if (!parsed) continue;
    findings.push(
      Object.freeze({
        tool: "yamllint" as const,
        file: normalizeFindingPath(parsed.file, rootDir),
        ...(Number.isInteger(parsed.line) && parsed.line > 0
          ? { line: parsed.line }
          : {}),
        code: parsed.code || "yamllint",
        message: parsed.message || "yamllint diagnostic",
      }),
    );
  }
  return Object.freeze(findings);
}

/**
 * Parse `tombi lint --diagnostics-format github` workflow command lines.
 */
export function parseTombiGithubFindings(
  text: string,
  rootDir = "",
): readonly StaticAnalysisFinding[] {
  const findings: StaticAnalysisFinding[] = [];
  for (const rawLine of String(text || "").split(/\r?\n/u)) {
    const match =
      /^::(?:error|warning)[ \t]+file=([^,]+),line=(\d+)(?:,[^:]*)?::([^\r\n]+)$/u.exec(
        rawLine.trim(),
      );
    if (!match) continue;
    const line = Number.parseInt(match[2] ?? "0", 10);
    const code = extractTombiTitleCode(rawLine);
    findings.push(
      Object.freeze({
        tool: "tombi" as const,
        file: normalizeFindingPath(match[1] ?? "", rootDir),
        ...(Number.isInteger(line) && line > 0 ? { line } : {}),
        code: code ?? "tombi",
        message: (match[3] ?? "tombi diagnostic").trim(),
      }),
    );
  }
  return Object.freeze(findings);
}
