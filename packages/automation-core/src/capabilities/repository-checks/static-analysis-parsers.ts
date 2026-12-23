/**
 * Pure-TS parsers normalizing CLI output from static-analysis tools
 * (`osv-scanner`, `biome`, `ruff`, `knip`, `vulture`, `ast-grep`, `golangci`)
 * into a uniform finding shape.
 * Zero filesystem, process, or network imports.
 */

import { trimTrailingChar } from "#shared/runtime/index.ts";

export const STATIC_ANALYSIS_TOOLS = Object.freeze([
  "osv-scanner",
  "biome",
  "ruff",
  "knip",
  "vulture",
  "ast-grep",
  "golangci",
  "ty",
  "hadolint",
  "yamllint",
  "tombi",
] as const);

export type StaticAnalysisTool = (typeof STATIC_ANALYSIS_TOOLS)[number];

export interface StaticAnalysisFinding {
  readonly tool: StaticAnalysisTool;
  readonly file: string;
  readonly line?: number;
  readonly code: string;
  readonly message: string;
  readonly sourceLine?: string;
}

/**
 * Normalize a reported path relative to `rootDir` using forward slashes.
 */
export function normalizeFindingPath(rawPath: string, rootDir = ""): string {
  const normalized = String(rawPath || "").replaceAll("\\", "/");
  const normalizedRoot = trimTrailingChar(
    String(rootDir || "").replaceAll("\\", "/"),
    "/",
  );
  if (normalizedRoot && normalized.startsWith(`${normalizedRoot}/`)) {
    return normalized.slice(normalizedRoot.length + 1);
  }
  return normalized.replace(/^\.\//u, "");
}

export function safeJsonParse(text: string): unknown {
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

function collectOsvPackageFindings(
  pkg: unknown,
  sourcePath: string,
  findings: StaticAnalysisFinding[],
): void {
  if (!pkg || typeof pkg !== "object") return;
  const pkgName = String(
    (pkg as { package?: { name?: string } }).package?.name || "unknown",
  );
  const vulns = (pkg as { vulnerabilities?: unknown }).vulnerabilities;
  if (!Array.isArray(vulns)) return;
  for (const vuln of vulns) {
    if (!vuln || typeof vuln !== "object") continue;
    const id = String((vuln as { id?: string }).id || "OSV-UNKNOWN");
    const summary = String(
      (vuln as { summary?: string }).summary || "vulnerability detected",
    );
    findings.push(
      Object.freeze({
        tool: "osv-scanner" as const,
        file: sourcePath,
        code: id,
        message: `${pkgName}: ${summary}`,
      }),
    );
  }
}

/**
 * Parse `osv-scanner scan source --format=json` output into normalized findings.
 */
export function parseOsvJsonFindings(
  jsonText: string,
  rootDir = "",
): readonly StaticAnalysisFinding[] {
  const parsed = safeJsonParse(jsonText);
  if (!parsed || typeof parsed !== "object") return Object.freeze([]);
  const results = (parsed as { results?: unknown }).results;
  if (!Array.isArray(results)) return Object.freeze([]);
  const findings: StaticAnalysisFinding[] = [];
  for (const result of results) {
    if (!result || typeof result !== "object") continue;
    const sourcePath = normalizeFindingPath(
      String(
        (result as { source?: { path?: string } }).source?.path || "unknown",
      ),
      rootDir,
    );
    const packages = (result as { packages?: unknown }).packages;
    if (!Array.isArray(packages)) continue;
    for (const pkg of packages) {
      collectOsvPackageFindings(pkg, sourcePath, findings);
    }
  }
  return Object.freeze(findings);
}

/**
 * Parse `biome check --reporter=json` output into normalized findings.
 */
export function parseBiomeJsonFindings(
  jsonText: string,
  rootDir = "",
): readonly StaticAnalysisFinding[] {
  const parsed = safeJsonParse(jsonText);
  if (!parsed || typeof parsed !== "object") return Object.freeze([]);
  const diagnostics = (parsed as { diagnostics?: unknown }).diagnostics;
  if (!Array.isArray(diagnostics)) return Object.freeze([]);
  const findings: StaticAnalysisFinding[] = [];
  for (const diag of diagnostics) {
    if (!diag || typeof diag !== "object") continue;
    const d = diag as {
      severity?: string;
      category?: string;
      description?: string;
      location?: { path?: string | { file?: string } };
    };
    if (d.severity !== "error" && d.severity !== "warning") continue;
    const rawPath =
      typeof d.location?.path === "string"
        ? d.location.path
        : String(d.location?.path?.file || "unknown");
    findings.push(
      Object.freeze({
        tool: "biome" as const,
        file: normalizeFindingPath(rawPath, rootDir),
        code: String(d.category || "biome"),
        message: String(d.description || d.category || "biome diagnostic"),
      }),
    );
  }
  return Object.freeze(findings);
}

/**
 * Parse `ruff check --output-format=json` output into normalized findings.
 */
export function parseRuffJsonFindings(
  jsonText: string,
  rootDir = "",
): readonly StaticAnalysisFinding[] {
  const parsed = safeJsonParse(jsonText);
  if (!Array.isArray(parsed)) return Object.freeze([]);
  const findings: StaticAnalysisFinding[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const row = item as {
      filename?: string;
      code?: string;
      message?: string;
      location?: { row?: number };
    };
    const line =
      typeof row.location?.row === "number" ? row.location.row : undefined;
    findings.push(
      Object.freeze({
        tool: "ruff" as const,
        file: normalizeFindingPath(String(row.filename || "unknown"), rootDir),
        ...(line === undefined ? {} : { line }),
        code: String(row.code || "RUFF"),
        message: String(row.message || "ruff finding"),
      }),
    );
  }
  return Object.freeze(findings);
}

interface KnipSymbol {
  readonly name?: string;
  readonly line?: number;
}

function toKnipItemFinding(
  file: string,
  category: string,
  item: unknown,
): StaticAnalysisFinding {
  const symbols = (Array.isArray(item) ? item : [item]).map(
    (symbol): KnipSymbol =>
      symbol && typeof symbol === "object"
        ? (symbol as KnipSymbol)
        : { name: String(symbol) },
  );
  const names = symbols.map((symbol) => symbol.name || category).join(", ");
  const line = symbols[0]?.line;
  return Object.freeze({
    tool: "knip" as const,
    file,
    ...(typeof line === "number" ? { line } : {}),
    code: category,
    message: `${category}: ${names}`,
  });
}

function collectKnipCategoryFindings(params: {
  readonly file: string;
  readonly category: string;
  readonly list: readonly unknown[];
  readonly seenFiles: Set<string>;
  readonly findings: StaticAnalysisFinding[];
}): void {
  for (const item of params.list) {
    if (params.category === "files") {
      if (params.seenFiles.has(params.file)) continue;
      params.seenFiles.add(params.file);
    }
    params.findings.push(toKnipItemFinding(params.file, params.category, item));
  }
}

function collectKnipUnusedFiles(
  rawFiles: unknown,
  rootDir: string,
  seenFiles: Set<string>,
  findings: StaticAnalysisFinding[],
): void {
  if (!Array.isArray(rawFiles)) return;
  for (const file of rawFiles) {
    if (typeof file !== "string" || !file) continue;
    const norm = normalizeFindingPath(file, rootDir);
    seenFiles.add(norm);
    findings.push(
      Object.freeze({
        tool: "knip" as const,
        file: norm,
        code: "files",
        message: "unused file reported by knip",
      }),
    );
  }
}

const KNIP_CODEOWNERS_FIELD = "owners";

function collectKnipRowFindings(
  row: unknown,
  rootDir: string,
  seenFiles: Set<string>,
  findings: StaticAnalysisFinding[],
): void {
  if (!row || typeof row !== "object") return;
  const { file: rawFile, ...fields } = row as Record<string, unknown>;
  const file = normalizeFindingPath(String(rawFile || "unknown"), rootDir);
  for (const [category, list] of Object.entries(fields)) {
    if (!Array.isArray(list) || category === KNIP_CODEOWNERS_FIELD) continue;
    collectKnipCategoryFindings({ file, category, list, seenFiles, findings });
  }
}

/**
 * Parse `knip --reporter json` output into normalized findings.
 */
export function parseKnipJsonFindings(
  jsonText: string,
  rootDir = "",
): readonly StaticAnalysisFinding[] {
  const parsed = safeJsonParse(jsonText);
  if (!parsed || typeof parsed !== "object") return Object.freeze([]);
  const doc = parsed as { files?: unknown; issues?: unknown };
  const findings: StaticAnalysisFinding[] = [];
  const seenFiles = new Set<string>();
  collectKnipUnusedFiles(doc.files, rootDir, seenFiles, findings);

  if (Array.isArray(doc.issues)) {
    for (const row of doc.issues) {
      collectKnipRowFindings(row, rootDir, seenFiles, findings);
    }
  }
  return Object.freeze(findings);
}

export interface ParsedLineFinding {
  readonly file: string;
  readonly line: number;
  readonly code: string;
  readonly message: string;
}

export function collectLineFindings(params: {
  readonly tool: StaticAnalysisTool;
  readonly text: string;
  readonly rootDir: string;
  readonly parseLine: (trimmed: string) => ParsedLineFinding | null;
}): readonly StaticAnalysisFinding[] {
  const { tool, text, rootDir, parseLine } = params;
  const findings: StaticAnalysisFinding[] = [];
  for (const rawLine of String(text || "").split(/\r?\n/u)) {
    const parsed = parseLine(rawLine.trim());
    if (!parsed) continue;
    findings.push(
      Object.freeze({
        tool,
        file: normalizeFindingPath(parsed.file, rootDir),
        ...(Number.isInteger(parsed.line) && parsed.line > 0
          ? { line: parsed.line }
          : {}),
        code: parsed.code || tool,
        message: parsed.message,
      }),
    );
  }
  return Object.freeze(findings);
}

function parseVultureLine(trimmed: string): ParsedLineFinding | null {
  const marker = /:(\d+):[ \t]+/u.exec(trimmed);
  if (!marker || marker.index === 0) return null;
  const file = trimmed.slice(0, marker.index);
  const line = Number.parseInt(marker[1] ?? "0", 10);
  const message = trimmed.slice(marker.index + marker[0].length).trim();
  if (message.length === 0) return null;
  return { file, line, code: vultureKindCode(message), message };
}

function vultureKindCode(message: string): string {
  const withoutNames = message.replaceAll(/'[^']*'/gu, " ");
  const kind = /^([a-z]+)\s+([a-z-]+)/u.exec(withoutNames);
  return kind ? `${kind[1] ?? ""}-${kind[2] ?? ""}` : "dead-code";
}

/**
 * Parse `vulture` plain-text output (`path:line: message`) into normalized findings.
 */
export function parseVultureTextFindings(
  text: string,
  rootDir = "",
): readonly StaticAnalysisFinding[] {
  return collectLineFindings({
    tool: "vulture",
    text,
    rootDir,
    parseLine: parseVultureLine,
  });
}

/**
 * Parse `ast-grep scan --json=compact` array output into normalized findings.
 */
export function parseAstGrepJsonFindings(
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
      ruleId?: string;
      message?: string;
      range?: { start?: { line?: number } };
    };
    const zeroLine = row.range?.start?.line;
    const line = typeof zeroLine === "number" ? zeroLine + 1 : undefined;
    findings.push(
      Object.freeze({
        tool: "ast-grep" as const,
        file: normalizeFindingPath(String(row.file || "unknown"), rootDir),
        ...(line === undefined ? {} : { line }),
        code: String(row.ruleId || "ast-grep"),
        message: String(row.message || row.ruleId || "ast-grep diagnostic"),
      }),
    );
  }
  return Object.freeze(findings);
}
