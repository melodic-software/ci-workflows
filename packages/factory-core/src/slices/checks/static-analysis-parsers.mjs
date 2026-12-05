/**
 * Pure-JS parsers normalizing CLI output from static-analysis tools
 * (`osv-scanner`, `biome`, `ruff`, `knip`, `vulture`) into a uniform finding shape.
 * Zero filesystem, process, or network imports.
 */

export const STATIC_ANALYSIS_TOOLS = Object.freeze(
  /** @type {const} */ (["osv-scanner", "biome", "ruff", "knip", "vulture"]),
);

/**
 * @typedef {"osv-scanner" | "biome" | "ruff" | "knip" | "vulture"} StaticAnalysisTool
 * @typedef {{
 *   readonly tool: StaticAnalysisTool;
 *   readonly file: string;
 *   readonly line?: number;
 *   readonly code: string;
 *   readonly message: string;
 * }} StaticAnalysisFinding
 */

/**
 * Normalize a reported path relative to `rootDir` using forward slashes.
 * @param {string} rawPath
 * @param {string} [rootDir]
 * @returns {string}
 */
export function normalizeFindingPath(rawPath, rootDir = "") {
  const normalized = String(rawPath || "").replaceAll("\\", "/");
  const normalizedRoot = String(rootDir || "")
    .replaceAll("\\", "/")
    .replace(/\/+$/u, "");
  if (normalizedRoot && normalized.startsWith(`${normalizedRoot}/`)) {
    return normalized.slice(normalizedRoot.length + 1);
  }
  return normalized.replace(/^\.\//u, "");
}

/**
 * Parse JSON text safely, returning `null` on empty or malformed input.
 * @param {string} text
 * @returns {unknown}
 */
function safeJsonParse(text) {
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

/**
 * Parse `osv-scanner scan source --format=json` output into normalized findings.
 * @param {string} jsonText
 * @param {string} [rootDir]
 * @returns {readonly StaticAnalysisFinding[]}
 */
export function parseOsvJsonFindings(jsonText, rootDir = "") {
  const parsed = safeJsonParse(jsonText);
  if (!parsed || typeof parsed !== "object") return Object.freeze([]);
  const results = /** @type {{ results?: unknown }} */ (parsed).results;
  if (!Array.isArray(results)) return Object.freeze([]);
  /** @type {StaticAnalysisFinding[]} */
  const findings = [];
  for (const result of results) {
    if (!result || typeof result !== "object") continue;
    const sourcePath = normalizeFindingPath(
      String(
        /** @type {{ source?: { path?: string } }} */ (result).source?.path ||
          "unknown",
      ),
      rootDir,
    );
    const packages = /** @type {{ packages?: unknown }} */ (result).packages;
    if (!Array.isArray(packages)) continue;
    for (const pkg of packages) {
      if (!pkg || typeof pkg !== "object") continue;
      const pkgName = String(
        /** @type {{ package?: { name?: string } }} */ (pkg).package?.name ||
          "unknown",
      );
      const vulns = /** @type {{ vulnerabilities?: unknown }} */ (pkg)
        .vulnerabilities;
      if (!Array.isArray(vulns)) continue;
      for (const vuln of vulns) {
        if (!vuln || typeof vuln !== "object") continue;
        const id = String(
          /** @type {{ id?: string }} */ (vuln).id || "OSV-UNKNOWN",
        );
        const summary = String(
          /** @type {{ summary?: string }} */ (vuln).summary ||
            "vulnerability detected",
        );
        findings.push(
          Object.freeze({
            tool: /** @type {const} */ ("osv-scanner"),
            file: sourcePath,
            code: id,
            message: `${pkgName}: ${summary}`,
          }),
        );
      }
    }
  }
  return Object.freeze(findings);
}

/**
 * Parse `biome check --reporter=json` output into normalized findings.
 * @param {string} jsonText
 * @param {string} [rootDir]
 * @returns {readonly StaticAnalysisFinding[]}
 */
export function parseBiomeJsonFindings(jsonText, rootDir = "") {
  const parsed = safeJsonParse(jsonText);
  if (!parsed || typeof parsed !== "object") return Object.freeze([]);
  const diagnostics = /** @type {{ diagnostics?: unknown }} */ (parsed)
    .diagnostics;
  if (!Array.isArray(diagnostics)) return Object.freeze([]);
  /** @type {StaticAnalysisFinding[]} */
  const findings = [];
  for (const diag of diagnostics) {
    if (!diag || typeof diag !== "object") continue;
    const d =
      /** @type {{ severity?: string; category?: string; description?: string; location?: { path?: string | { file?: string } } }} */ (
        diag
      );
    if (d.severity !== "error" && d.severity !== "warning") continue;
    const rawPath =
      typeof d.location?.path === "string"
        ? d.location.path
        : String(d.location?.path?.file || "unknown");
    findings.push(
      Object.freeze({
        tool: /** @type {const} */ ("biome"),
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
 * @param {string} jsonText
 * @param {string} [rootDir]
 * @returns {readonly StaticAnalysisFinding[]}
 */
export function parseRuffJsonFindings(jsonText, rootDir = "") {
  const parsed = safeJsonParse(jsonText);
  if (!Array.isArray(parsed)) return Object.freeze([]);
  /** @type {StaticAnalysisFinding[]} */
  const findings = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const row =
      /** @type {{ filename?: string; code?: string; message?: string; location?: { row?: number } }} */ (
        item
      );
    const line =
      typeof row.location?.row === "number" ? row.location.row : undefined;
    findings.push(
      Object.freeze({
        tool: /** @type {const} */ ("ruff"),
        file: normalizeFindingPath(String(row.filename || "unknown"), rootDir),
        ...(line !== undefined ? { line } : {}),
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

/**
 * Parse `knip --reporter json` output into normalized findings.
 * @param {string} jsonText
 * @param {string} [rootDir]
 * @returns {readonly StaticAnalysisFinding[]}
 */
export function parseKnipJsonFindings(jsonText, rootDir = "") {
  const parsed = safeJsonParse(jsonText);
  if (!parsed || typeof parsed !== "object") return Object.freeze([]);
  const doc = /** @type {{ files?: unknown; issues?: unknown }} */ (parsed);
  /** @type {StaticAnalysisFinding[]} */
  const findings = [];
  const seenFiles = new Set();

  if (Array.isArray(doc.files)) {
    for (const file of doc.files) {
      if (typeof file !== "string" || !file) continue;
      const norm = normalizeFindingPath(file, rootDir);
      seenFiles.add(norm);
      findings.push(
        Object.freeze({
          tool: /** @type {const} */ ("knip"),
          file: norm,
          code: "unused-file",
          message: "unused file reported by knip",
        }),
      );
    }
  }

  if (Array.isArray(doc.issues)) {
    for (const entry of doc.issues) {
      if (!entry || typeof entry !== "object") continue;
      const rec = /** @type {Record<string, unknown>} */ (entry);
      const file = normalizeFindingPath(String(rec.file || "unknown"), rootDir);
      for (const category of KNIP_ISSUE_CATEGORIES) {
        const list = rec[category];
        if (!Array.isArray(list)) continue;
        for (const item of list) {
          const name =
            typeof item === "string"
              ? item
              : String(
                  /** @type {{ name?: string }} */ (item)?.name || category,
                );
          if (category === "files" && seenFiles.has(file)) continue;
          if (category === "files") seenFiles.add(file);
          const line =
            typeof (/** @type {{ line?: number }} */ (item)?.line) === "number"
              ? /** @type {{ line: number }} */ (item).line
              : undefined;
          findings.push(
            Object.freeze({
              tool: /** @type {const} */ ("knip"),
              file,
              ...(line !== undefined ? { line } : {}),
              code: category === "files" ? "unused-file" : `unused-${category}`,
              message: `${category}: ${name}`,
            }),
          );
        }
      }
    }
  }
  return Object.freeze(findings);
}

/**
 * Parse `vulture` plain-text output (`path:line: message`) into normalized findings.
 * @param {string} text
 * @param {string} [rootDir]
 * @returns {readonly StaticAnalysisFinding[]}
 */
export function parseVultureTextFindings(text, rootDir = "") {
  /** @type {StaticAnalysisFinding[]} */
  const findings = [];
  for (const rawLine of String(text || "").split(/\r?\n/u)) {
    const match = /^(.+?):(\d+):\s+(.+)$/u.exec(rawLine.trim());
    if (!match) continue;
    const file = normalizeFindingPath(match[1] ?? "", rootDir);
    const line = Number.parseInt(match[2] ?? "0", 10);
    const message = (match[3] ?? "").trim();
    findings.push(
      Object.freeze({
        tool: /** @type {const} */ ("vulture"),
        file,
        ...(Number.isInteger(line) && line > 0 ? { line } : {}),
        code: "dead-code",
        message,
      }),
    );
  }
  return Object.freeze(findings);
}
