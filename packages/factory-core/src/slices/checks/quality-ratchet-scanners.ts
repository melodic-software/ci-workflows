/**
 * Pure-TS quality ratchet scanners:
 * - `maxInlineScriptLines`: multiline `actions/github-script` `script:` blocks
 * - `noDeepParentTraversal`: cross-boundary deep parent traversals (3+ levels)
 * - `evaluateMutationSignal`: diff-scoped mutation kill-rate verification
 * Zero filesystem, process, or network imports.
 */

import type { FileContentInput } from "./ratchet-scanners.ts";

const DEEP_PARENT_TRAVERSAL_RE = /(?:\.\.[\\/]){3,}/gu;
const WORKFLOW_OR_ACTION_RE =
  /^(?:\.github\/workflows\/[^/]+\.ya?ml|\.github\/actions\/.+\/action\.ya?ml)$/u;
const SOURCE_OR_CONFIG_EXT_RE =
  /\.(?:[cm]?js|[cm]?ts|py|go|sh|bash|ps1|ya?ml|json)$/u;
const SKIP_SCAN_PATH_RE =
  /(?:^|\/)(?:node_modules|vendor|fixtures|testdata|__snapshots__)\//u;

export interface InlineScriptLinesFinding {
  readonly rule: "max-inline-script-lines";
  readonly file: string;
  readonly line: number;
  readonly actual: number;
  readonly limit: number;
  readonly message: string;
}

export interface DeepParentTraversalFinding {
  readonly rule: "no-deep-parent-traversal";
  readonly severity: "error" | "warning";
  readonly file: string;
  readonly line: number;
  readonly actual: number;
  readonly message: string;
}

export interface MutationFileSummary {
  readonly path: string;
  readonly killed: number;
  readonly survived: number;
  readonly timeout?: number;
  readonly noCoverage?: number;
}

export interface MutationReportInput {
  readonly killed?: number;
  readonly survived?: number;
  readonly timeout?: number;
  readonly noCoverage?: number;
  readonly files?: readonly MutationFileSummary[];
}

export interface MutationSignalFinding {
  readonly rule: "mutation-kill-rate";
  readonly file: string;
  readonly actual: number;
  readonly limit: number;
  readonly message: string;
}

export interface MutationSignalEvaluation {
  readonly status: "pass" | "fail" | "skip";
  readonly killRatePct: number | null;
  readonly detected: number;
  readonly total: number;
  readonly scopedFiles: readonly string[];
  readonly findings: readonly MutationSignalFinding[];
}

function normalizePath(filePath: string): string {
  return filePath.replaceAll("\\", "/").replace(/^\.\//u, "");
}

/**
 * Scan workflow and composite-action YAML files for multiline inline `script:` blocks
 * exceeding `maxInlineScriptLines` non-empty lines.
 */
export function evaluateInlineScriptLines(
  files: readonly FileContentInput[],
  maxInlineScriptLines = 15,
): readonly InlineScriptLinesFinding[] {
  const findings: InlineScriptLinesFinding[] = [];
  for (const file of files) {
    const normalized = normalizePath(file.path);
    if (!WORKFLOW_OR_ACTION_RE.test(normalized)) continue;
    const lines = file.content.split(/\r?\n/u);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      const match = /^(\s*)(?:-\s+)?script:\s*[|>][+-]?\s*(?:#.*)?$/u.exec(
        line,
      );
      if (!match) continue;
      const keyIndent = (match[1] ?? "").length;
      const startLine = i + 1;
      let blockIndent = -1;
      let nonEmptyLines = 0;
      let j = i + 1;
      for (; j < lines.length; j += 1) {
        const body = lines[j] ?? "";
        if (body.trim() === "") continue;
        const indent = (/^(\s*)/u.exec(body)?.[1] ?? "").length;
        if (indent <= keyIndent) break;
        if (blockIndent === -1) blockIndent = indent;
        if (indent < blockIndent) break;
        nonEmptyLines += 1;
      }
      if (nonEmptyLines > maxInlineScriptLines) {
        findings.push(
          Object.freeze({
            rule: "max-inline-script-lines" as const,
            file: normalized,
            line: startLine,
            actual: nonEmptyLines,
            limit: maxInlineScriptLines,
            message: `inline script block has ${String(nonEmptyLines)} non-empty lines (max ${String(maxInlineScriptLines)})`,
          }),
        );
      }
      i = j - 1;
    }
  }
  return Object.freeze(findings);
}

/**
 * Scan tracked source and config files for cross-boundary deep parent traversals (3+ parent segments).
 */
export function evaluateDeepParentTraversals(
  files: readonly FileContentInput[],
  mode: "off" | "warn" | "error" = "error",
): readonly DeepParentTraversalFinding[] {
  if (mode === "off") return Object.freeze([]);
  const severity: "error" | "warning" = mode === "warn" ? "warning" : "error";
  const findings: DeepParentTraversalFinding[] = [];
  for (const file of files) {
    const normalized = normalizePath(file.path);
    if (
      SKIP_SCAN_PATH_RE.test(normalized) ||
      !SOURCE_OR_CONFIG_EXT_RE.test(normalized)
    ) {
      continue;
    }
    const lines = file.content.split(/\r?\n/u);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      DEEP_PARENT_TRAVERSAL_RE.lastIndex = 0;
      for (const match of line.matchAll(DEEP_PARENT_TRAVERSAL_RE)) {
        const depth = Math.floor(match[0].length / 3);
        findings.push(
          Object.freeze({
            rule: "no-deep-parent-traversal" as const,
            severity,
            file: normalized,
            line: i + 1,
            actual: depth,
            message: `cross-boundary parent traversal (${String(depth)} levels) detected; use package.json imports, marker lookup, or canonical URIs`,
          }),
        );
      }
    }
  }
  return Object.freeze(findings);
}

/**
 * Evaluate a diff-scoped mutation test summary against `minKillRatePct`.
 * Skips cleanly when no mutation report is supplied or no changed files carry mutants.
 */
export function evaluateMutationSignal(input: {
  readonly mutationReport?: MutationReportInput | null;
  readonly changedFiles?: readonly string[];
  readonly minKillRatePct?: number;
}): MutationSignalEvaluation {
  const minKillRatePct = input.minKillRatePct ?? 60;
  const report = input.mutationReport;
  if (!report) {
    return Object.freeze({
      status: "skip" as const,
      killRatePct: null,
      detected: 0,
      total: 0,
      scopedFiles: Object.freeze([]),
      findings: Object.freeze([]),
    });
  }

  const changedSet =
    input.changedFiles && input.changedFiles.length > 0
      ? new Set(input.changedFiles.map(normalizePath))
      : null;

  if (Array.isArray(report.files) && report.files.length > 0) {
    const scoped = changedSet
      ? report.files.filter((entry) =>
          changedSet.has(normalizePath(entry.path)),
        )
      : report.files;
    let detected = 0;
    let total = 0;
    const scopedFiles: string[] = [];
    const findings: MutationSignalFinding[] = [];
    for (const entry of scoped) {
      const norm = normalizePath(entry.path);
      const fileDetected = (entry.killed ?? 0) + (entry.timeout ?? 0);
      const fileTotal =
        fileDetected + (entry.survived ?? 0) + (entry.noCoverage ?? 0);
      if (fileTotal <= 0) continue;
      scopedFiles.push(norm);
      detected += fileDetected;
      total += fileTotal;
      const fileRate = Math.round((fileDetected / fileTotal) * 10000) / 100;
      if (fileRate < minKillRatePct) {
        findings.push(
          Object.freeze({
            rule: "mutation-kill-rate" as const,
            file: norm,
            actual: fileRate,
            limit: minKillRatePct,
            message: `diff-scoped mutation kill rate ${String(fileRate)}% (${String(fileDetected)}/${String(fileTotal)}) is below minimum ${String(minKillRatePct)}%`,
          }),
        );
      }
    }
    if (total === 0) {
      return Object.freeze({
        status: "skip" as const,
        killRatePct: null,
        detected: 0,
        total: 0,
        scopedFiles: Object.freeze([]),
        findings: Object.freeze([]),
      });
    }
    const killRatePct = Math.round((detected / total) * 10000) / 100;
    return Object.freeze({
      status: findings.length === 0 ? ("pass" as const) : ("fail" as const),
      killRatePct,
      detected,
      total,
      scopedFiles: Object.freeze(scopedFiles),
      findings: Object.freeze(findings),
    });
  }

  const detected = (report.killed ?? 0) + (report.timeout ?? 0);
  const total = detected + (report.survived ?? 0) + (report.noCoverage ?? 0);
  if (total <= 0) {
    return Object.freeze({
      status: "skip" as const,
      killRatePct: null,
      detected: 0,
      total: 0,
      scopedFiles: Object.freeze([]),
      findings: Object.freeze([]),
    });
  }
  const killRatePct = Math.round((detected / total) * 10000) / 100;
  const findings: MutationSignalFinding[] =
    killRatePct < minKillRatePct
      ? [
          Object.freeze({
            rule: "mutation-kill-rate" as const,
            file: "mutation-report",
            actual: killRatePct,
            limit: minKillRatePct,
            message: `diff-scoped mutation kill rate ${String(killRatePct)}% (${String(detected)}/${String(total)}) is below minimum ${String(minKillRatePct)}%`,
          }),
        ]
      : [];
  return Object.freeze({
    status: findings.length === 0 ? ("pass" as const) : ("fail" as const),
    killRatePct,
    detected,
    total,
    scopedFiles: Object.freeze([]),
    findings: Object.freeze(findings),
  });
}
