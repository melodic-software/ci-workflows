/**
 * Pure-TS parsers normalizing CLI output from static-analysis tools
 * (`osv-scanner`, `biome`, `ruff`, `knip`, `vulture`, `ast-grep`, `golangci`)
 * into a uniform finding shape.
 * Zero filesystem, process, or network imports.
 */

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
}

/**
 * Normalize a reported path relative to `rootDir` using forward slashes.
 */
export function normalizeFindingPath(rawPath: string, rootDir = ""): string {
  const normalized = String(rawPath || "").replaceAll("\\", "/");
  const normalizedRoot = String(rootDir || "")
    .replaceAll("\\", "/")
    .replace(/\/+$/u, "");
  if (normalizedRoot && normalized.startsWith(`${normalizedRoot}/`)) {
    return normalized.slice(normalizedRoot.length + 1);
  }
  return normalized.replace(/^\.\//u, "");
}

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

const KNIP_ISSUE_CATEGORIES = Object.freeze([
  "files",
  "dependencies",
  "devDependencies",
  "optionalPeerDependencies",
  "unlisted",
  "binaries",
  "unresolved",
  "exports",
  "types",
  "nsExports",
  "nsTypes",
  "duplicates",
  "enumMembers",
  "namespaceMembers",
]);

function toKnipItemFinding(
  file: string,
  category: string,
  item: unknown,
): StaticAnalysisFinding {
  const itemObj =
    item && typeof item === "object"
      ? (item as { name?: string; line?: number })
      : null;
  const name =
    typeof item === "string" ? item : String(itemObj?.name || category);
  const line = typeof itemObj?.line === "number" ? itemObj.line : undefined;
  return Object.freeze({
    tool: "knip" as const,
    file,
    ...(line === undefined ? {} : { line }),
    code: category === "files" ? "unused-file" : `unused-${category}`,
    message: `${category}: ${name}`,
  });
}

function collectKnipCategoryFindings(params: {
  readonly file: string;
  readonly category: string;
  readonly list: unknown;
  readonly seenFiles: Set<string>;
  readonly findings: StaticAnalysisFinding[];
}): void {
  if (!Array.isArray(params.list)) return;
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
        code: "unused-file",
        message: "unused file reported by knip",
      }),
    );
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
    for (const entry of doc.issues) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      const file = normalizeFindingPath(String(rec.file || "unknown"), rootDir);
      for (const category of KNIP_ISSUE_CATEGORIES) {
        collectKnipCategoryFindings({
          file,
          category,
          list: rec[category],
          seenFiles,
          findings,
        });
      }
    }
  }
  return Object.freeze(findings);
}

/**
 * Parse `vulture` plain-text output (`path:line: message`) into normalized findings.
 */
export function parseVultureTextFindings(
  text: string,
  rootDir = "",
): readonly StaticAnalysisFinding[] {
  const findings: StaticAnalysisFinding[] = [];
  for (const rawLine of String(text || "").split(/\r?\n/u)) {
    const match = /^(.+?):(\d+):\s+(.+)$/u.exec(rawLine.trim());
    if (!match) continue;
    const file = normalizeFindingPath(match[1] ?? "", rootDir);
    const line = Number.parseInt(match[2] ?? "0", 10);
    const message = (match[3] ?? "").trim();
    findings.push(
      Object.freeze({
        tool: "vulture" as const,
        file,
        ...(Number.isInteger(line) && line > 0 ? { line } : {}),
        code: "dead-code",
        message,
      }),
    );
  }
  return Object.freeze(findings);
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
