/**
 * Pure-TS quality ratchet scanners:
 * - `maxInlineScriptLines`: multiline `actions/github-script` `script:` blocks
 * - `noDeepParentTraversal`: cross-boundary deep parent traversals (3+ levels)
 * - `evaluateDiffMutationReport`: diff-scoped surviving-mutant advisory reporting
 * Zero filesystem, process, or network imports.
 */

import {
  type FileContentInput,
  scanWorkflowLiteralBlocks,
} from "./ratchet-scanners.ts";

const DEEP_PARENT_TRAVERSAL_RE = /(?:\.\.[\\/]){3,}/gu;
const SOURCE_OR_CONFIG_EXT_RE =
  /\.(?:[cm]?js|[cm]?ts|py|go|sh|bash|ps1|ya?ml|json)$/u;
const SKIP_SCAN_PATH_RE =
  /(?:^|\/)(?:node_modules|vendor|fixtures|testdata|__snapshots__)\//u;
const SKIP_SCAN_FILE_RE =
  /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|packages\.lock\.json)$/u;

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

export interface SurvivingMutantEntry {
  readonly id?: string;
  readonly mutator?: string;
  readonly line?: number;
  readonly description?: string;
}

export interface MutationFileSummary {
  readonly path: string;
  readonly killed: number;
  readonly survived: number;
  readonly timeout?: number;
  readonly noCoverage?: number;
  readonly survivingMutants?: readonly SurvivingMutantEntry[];
}

export interface MutationMutantRecord {
  readonly id?: string;
  readonly file: string;
  readonly line?: number;
  readonly mutator?: string;
  readonly status: string;
  readonly description?: string;
}

export interface MutationReportInput {
  readonly killed?: number;
  readonly survived?: number;
  readonly timeout?: number;
  readonly noCoverage?: number;
  readonly files?: readonly MutationFileSummary[];
  readonly mutants?: readonly MutationMutantRecord[];
}

export interface DiffMutationFinding {
  readonly rule: "diff-surviving-mutants";
  readonly severity: "warning";
  readonly file: string;
  readonly line?: number;
  readonly survivedCount: number;
  readonly message: string;
}

export interface DiffMutationReport {
  readonly status: "skip" | "clean" | "reported";
  readonly detected: number;
  readonly survived: number;
  readonly total: number;
  readonly scopedFiles: readonly string[];
  readonly findings: readonly DiffMutationFinding[];
}

function normalizePath(filePath: string): string {
  return filePath.replaceAll("\\", "/").replace(/^\.\//u, "");
}

function skippedMutationReport(): DiffMutationReport {
  return Object.freeze({
    status: "skip" as const,
    detected: 0,
    survived: 0,
    total: 0,
    scopedFiles: Object.freeze([]),
    findings: Object.freeze([]),
  });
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
  scanWorkflowLiteralBlocks({
    files,
    keyPattern: /^(\s*)(?:-\s+)?script:\s*[|>][+-]?\s*(?:#.*)?$/u,
    limit: maxInlineScriptLines,
    onExceed: (m) => {
      findings.push(
        Object.freeze({
          rule: "max-inline-script-lines" as const,
          file: m.file,
          line: m.line,
          actual: m.actual,
          limit: m.limit,
          message: `inline script block has ${String(m.actual)} non-empty lines (max ${String(m.limit)})`,
        }),
      );
    },
  });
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
      SKIP_SCAN_FILE_RE.test(normalized) ||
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

function formatMutantFinding(
  file: string,
  survivedCount: number,
  detail?: SurvivingMutantEntry,
): DiffMutationFinding {
  const mutatorPrefix = detail?.mutator ? `[${detail.mutator}] ` : "";
  const message = detail
    ? `surviving diff mutant: ${mutatorPrefix}${detail.description ?? "mutant escaped changed-file tests"}`
    : `${String(survivedCount)} surviving mutant(s) in changed file`;
  return Object.freeze({
    rule: "diff-surviving-mutants" as const,
    severity: "warning" as const,
    file,
    ...(typeof detail?.line === "number" ? { line: detail.line } : {}),
    survivedCount,
    message,
  });
}

function buildRecordDetail(record: MutationMutantRecord): SurvivingMutantEntry {
  return {
    ...(record.id ? { id: record.id } : {}),
    ...(record.mutator ? { mutator: record.mutator } : {}),
    ...(typeof record.line === "number" ? { line: record.line } : {}),
    ...(record.description ? { description: record.description } : {}),
  };
}

function collectFromMutantRecords(
  mutants: readonly MutationMutantRecord[],
  changedSet: ReadonlySet<string> | null,
): DiffMutationReport {
  let detected = 0;
  let survived = 0;
  let total = 0;
  const scopedFiles = new Set<string>();
  const findings: DiffMutationFinding[] = [];

  for (const record of mutants) {
    const norm = normalizePath(record.file);
    if (changedSet !== null && !changedSet.has(norm)) continue;
    scopedFiles.add(norm);
    total += 1;
    const status = record.status.trim().toLowerCase();
    if (status === "killed" || status === "timeout") {
      detected += 1;
    } else if (status === "survived" || status === "nocoverage") {
      survived += 1;
      findings.push(formatMutantFinding(norm, 1, buildRecordDetail(record)));
    }
  }
  if (total === 0) return skippedMutationReport();
  return Object.freeze({
    status: findings.length === 0 ? ("clean" as const) : ("reported" as const),
    detected,
    survived,
    total,
    scopedFiles: Object.freeze([...scopedFiles]),
    findings: Object.freeze(findings),
  });
}

function pushEntryMutantFindings(
  norm: string,
  entry: MutationFileSummary,
  fileSurvived: number,
  findings: DiffMutationFinding[],
): void {
  if (entry.survivingMutants && entry.survivingMutants.length > 0) {
    for (const detail of entry.survivingMutants) {
      findings.push(formatMutantFinding(norm, 1, detail));
    }
    return;
  }
  if (fileSurvived > 0) {
    findings.push(formatMutantFinding(norm, fileSurvived));
  }
}

function evaluatePerFileMutationReport(
  files: readonly MutationFileSummary[],
  changedSet: ReadonlySet<string> | null,
): DiffMutationReport {
  const scoped = changedSet
    ? files.filter((entry) => changedSet.has(normalizePath(entry.path)))
    : files;
  let detected = 0;
  let survived = 0;
  let total = 0;
  const scopedFiles: string[] = [];
  const findings: DiffMutationFinding[] = [];

  for (const entry of scoped) {
    const norm = normalizePath(entry.path);
    const fileDetected = (entry.killed ?? 0) + (entry.timeout ?? 0);
    const fileSurvived = (entry.survived ?? 0) + (entry.noCoverage ?? 0);
    const fileTotal = fileDetected + fileSurvived;
    if (fileTotal <= 0) continue;
    scopedFiles.push(norm);
    detected += fileDetected;
    survived += fileSurvived;
    total += fileTotal;
    pushEntryMutantFindings(norm, entry, fileSurvived, findings);
  }
  if (total === 0) return skippedMutationReport();
  return Object.freeze({
    status: findings.length === 0 ? ("clean" as const) : ("reported" as const),
    detected,
    survived,
    total,
    scopedFiles: Object.freeze(scopedFiles),
    findings: Object.freeze(findings),
  });
}

/**
 * Report surviving mutants scoped strictly to PR changed files without enforcing
 * a numeric percentage gate.
 */
export function evaluateDiffMutationReport(input: {
  readonly mutationReport?: MutationReportInput | null;
  readonly changedFiles?: readonly string[];
}): DiffMutationReport {
  const report = input.mutationReport;
  if (!report) return skippedMutationReport();
  const changedSet =
    input.changedFiles && input.changedFiles.length > 0
      ? new Set(input.changedFiles.map(normalizePath))
      : null;

  if (Array.isArray(report.mutants) && report.mutants.length > 0) {
    return collectFromMutantRecords(report.mutants, changedSet);
  }
  if (Array.isArray(report.files) && report.files.length > 0) {
    return evaluatePerFileMutationReport(report.files, changedSet);
  }

  const detected = (report.killed ?? 0) + (report.timeout ?? 0);
  const survived = (report.survived ?? 0) + (report.noCoverage ?? 0);
  const total = detected + survived;
  if (total <= 0) return skippedMutationReport();
  const findings =
    survived > 0 ? [formatMutantFinding("mutation-report", survived)] : [];
  return Object.freeze({
    status: findings.length === 0 ? ("clean" as const) : ("reported" as const),
    detected,
    survived,
    total,
    scopedFiles: Object.freeze([]),
    findings: Object.freeze(findings),
  });
}
