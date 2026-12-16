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

function toGolangciFinding(
  issue: unknown,
  rootDir: string,
): StaticAnalysisFinding | null {
  if (!issue || typeof issue !== "object") return null;
  const row = issue as {
    FromLinter?: string;
    Text?: string;
    Pos?: { Filename?: string; Line?: number };
  };
  const rawLine = row.Pos?.Line;
  const line = typeof rawLine === "number" && rawLine > 0 ? rawLine : undefined;
  return Object.freeze({
    tool: "golangci" as const,
    file: normalizeFindingPath(String(row.Pos?.Filename || "unknown"), rootDir),
    ...(line === undefined ? {} : { line }),
    code: String(row.FromLinter || "golangci"),
    message: String(row.Text || row.FromLinter || "golangci diagnostic"),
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

/**
 * Parse `ty check --output-format concise` lines (`path:line:col: error[code] msg`).
 */
export function parseTyConciseFindings(
  text: string,
  rootDir = "",
): readonly StaticAnalysisFinding[] {
  const findings: StaticAnalysisFinding[] = [];
  for (const rawLine of String(text || "").split(/\r?\n/u)) {
    const match =
      /^(.+?):(\d+):(\d+):\s+(?:error|warning)\[([^\]]+)\]\s+(.+)$/u.exec(
        rawLine.trim(),
      );
    if (!match) continue;
    const line = Number.parseInt(match[2] ?? "0", 10);
    findings.push(
      Object.freeze({
        tool: "ty" as const,
        file: normalizeFindingPath(match[1] ?? "", rootDir),
        ...(Number.isInteger(line) && line > 0 ? { line } : {}),
        code: (match[4] ?? "ty").trim(),
        message: (match[5] ?? "ty diagnostic").trim(),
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

/**
 * Parse `yamllint -f parsable` lines (`path:line:col: [level] msg (rule)`).
 */
export function parseYamllintParsableFindings(
  text: string,
  rootDir = "",
): readonly StaticAnalysisFinding[] {
  const findings: StaticAnalysisFinding[] = [];
  for (const rawLine of String(text || "").split(/\r?\n/u)) {
    const match =
      /^(.+?):(\d+):(\d+):\s+\[(?:error|warning)\]\s+(.+?)\s+\(([^)]+)\)$/u.exec(
        rawLine.trim(),
      );
    if (!match) continue;
    const line = Number.parseInt(match[2] ?? "0", 10);
    findings.push(
      Object.freeze({
        tool: "yamllint" as const,
        file: normalizeFindingPath(match[1] ?? "", rootDir),
        ...(Number.isInteger(line) && line > 0 ? { line } : {}),
        code: (match[5] ?? "yamllint").trim(),
        message: (match[4] ?? "yamllint diagnostic").trim(),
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
      /^::(?:error|warning)\s+file=([^,]+),line=(\d+)(?:,[^:]*)?::(.+)$/u.exec(
        rawLine.trim(),
      );
    if (!match) continue;
    const line = Number.parseInt(match[2] ?? "0", 10);
    const titleMatch = /title=tombi\s+\(([^)]+)\)/u.exec(rawLine);
    findings.push(
      Object.freeze({
        tool: "tombi" as const,
        file: normalizeFindingPath(match[1] ?? "", rootDir),
        ...(Number.isInteger(line) && line > 0 ? { line } : {}),
        code: (titleMatch?.[1] ?? "tombi").trim(),
        message: (match[3] ?? "tombi diagnostic").trim(),
      }),
    );
  }
  return Object.freeze(findings);
}
