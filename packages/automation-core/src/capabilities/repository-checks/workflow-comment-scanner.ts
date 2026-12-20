import type { RatchetMode } from "#shared/kernel/index.ts";

import type { FileContentInput } from "./param-scanner.ts";
import type { WorkflowStructuralFinding } from "./workflow-finding.ts";

const WORKFLOW_FILE_RE = /^\.github\/workflows\/[^/]+\.ya?ml$/u;
const ACTION_FILE_RE = /^\.github\/actions\/.+\/action\.ya?ml$/u;
const SYNC_MANAGED_CALLER_WORKFLOWS = new Set([
  ".github/workflows/maintenance-check-links-online.yml",
  ".github/workflows/pr-check-managed-files.yml",
  ".github/workflows/pr-check-managed-files-hosted.yml",
  ".github/workflows/pr-automerge-dependabot.yml",
  ".github/workflows/pr-automerge-dependabot-hosted.yml",
]);
const SYNC_MANAGED_MARKER =
  "# SYNC-MANAGED FILE: DO NOT EDIT IN THE CONSUMING REPOSITORY.";
const SHA_PIN_COMMENT_RE =
  /@[0-9a-f]{40}\s+#\s*v?[0-9]+(?:\.[0-9]+)*(?:[.-][A-Za-z0-9._-]+)?\s*$/u;
const RUN_OR_SCRIPT_BLOCK_RE =
  /^(?:-\s+)?(?:run|script)\s*:\s*[|>](?:[1-9][-+]?|[-+]?[1-9]?)?(?:\s*(?:#.*)?)?$/u;
const BLOCK_SCALAR_INDICATOR_RE =
  /^[|>](?:[1-9][-+]?|[-+]?[1-9]?)?(?:\s*(?:#.*)?)?$/u;
const HEREDOC_START_RE = /<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/u;

function normalizePath(filePath: string): string {
  return filePath.replace(/\\/gu, "/").replace(/^\.\//u, "");
}

function isWorkflowFile(filePath: string): boolean {
  return WORKFLOW_FILE_RE.test(filePath);
}

function isWorkflowOrAction(filePath: string): boolean {
  return WORKFLOW_FILE_RE.test(filePath) || ACTION_FILE_RE.test(filePath);
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

function blockScalarIndent(line: string): number | null {
  const indent = indentOf(line);
  let keyIndent = indent;
  let rest = line.slice(indent);
  if (rest.length === 0 || rest.startsWith("#")) {
    return null;
  }
  let hadSequenceItem = false;
  while (true) {
    const seqMatch = /^-\s+/u.exec(rest);
    if (!seqMatch) break;
    hadSequenceItem = true;
    keyIndent += seqMatch[0].length;
    rest = rest.slice(seqMatch[0].length);
  }
  if (hadSequenceItem && BLOCK_SCALAR_INDICATOR_RE.test(rest.trim())) {
    return indent;
  }
  const colonIndex = rest.indexOf(":");
  if (colonIndex <= 0) {
    return null;
  }
  const afterColon = rest.slice(colonIndex + 1).trim();
  if (!BLOCK_SCALAR_INDICATOR_RE.test(afterColon)) {
    return null;
  }
  return keyIndent;
}

function hasDisallowedInlineComment(line: string): boolean {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (
      ch === "#" &&
      !inSingle &&
      !inDouble &&
      i > 0 &&
      /\s/u.test(line[i - 1] ?? "")
    ) {
      return !SHA_PIN_COMMENT_RE.test(line);
    }
  }
  return false;
}

function scanScriptBlockComments(params: {
  readonly normalized: string;
  readonly lines: readonly string[];
  readonly startIndex: number;
  readonly blockIndent: number;
  readonly severity: "error" | "warning";
  readonly findings: WorkflowStructuralFinding[];
}): number {
  const { normalized, lines, startIndex, blockIndent, severity, findings } =
    params;
  let index = startIndex;
  let heredocDelimiter: string | null = null;

  while (index < lines.length) {
    const raw = lines[index] ?? "";
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      index += 1;
      continue;
    }
    if (indentOf(raw) <= blockIndent) {
      break;
    }
    if (heredocDelimiter !== null) {
      if (trimmed === heredocDelimiter) {
        heredocDelimiter = null;
      }
      index += 1;
      continue;
    }
    if (trimmed.startsWith("#")) {
      findings.push(
        Object.freeze({
          rule: "zero-workflow-comments",
          severity,
          file: normalized,
          line: index + 1,
          actual: 1,
          limit: 0,
          message:
            "Workflow/action YAML must contain zero comments or inline suppressions (excluding third-party 40-hex SHA version tags).",
        }),
      );
      index += 1;
      continue;
    }
    const heredocMatch = HEREDOC_START_RE.exec(trimmed);
    if (heredocMatch?.[1]) {
      heredocDelimiter = heredocMatch[1];
    }
    index += 1;
  }

  return index;
}

export function evaluateWorkflowComments(
  files: readonly FileContentInput[],
  mode: RatchetMode = "off",
): readonly WorkflowStructuralFinding[] {
  if (mode === "off") return [];
  const severity: "error" | "warning" = mode === "warn" ? "warning" : "error";
  const findings: WorkflowStructuralFinding[] = [];

  for (const file of files) {
    const normalized = normalizePath(file.path);
    if (!isWorkflowOrAction(normalized)) continue;
    const lines = file.content.split(/\r?\n/u);
    if (
      SYNC_MANAGED_CALLER_WORKFLOWS.has(normalized) &&
      lines.slice(0, 5).some((line) => line.trim() === SYNC_MANAGED_MARKER)
    ) {
      continue;
    }
    let blockIndent = -1;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      const indent = indentOf(line);

      if (blockIndent >= 0) {
        if (indent > blockIndent) continue;
        blockIndent = -1;
      }
      if (RUN_OR_SCRIPT_BLOCK_RE.test(trimmed)) {
        if (hasDisallowedInlineComment(line)) {
          findings.push(
            Object.freeze({
              rule: "zero-workflow-comments",
              severity,
              file: normalized,
              line: i + 1,
              actual: 1,
              limit: 0,
              message:
                "Workflow/action YAML must contain zero comments or inline suppressions (excluding third-party 40-hex SHA version tags).",
            }),
          );
        }
        const nextIndex = scanScriptBlockComments({
          normalized,
          lines,
          startIndex: i + 1,
          blockIndent: blockScalarIndent(line) ?? indent,
          severity,
          findings,
        });
        i = nextIndex - 1;
        continue;
      }
      const nextBlockIndent = blockScalarIndent(line);
      if (nextBlockIndent !== null) {
        blockIndent = nextBlockIndent;
      }
      if (trimmed.startsWith("#") || hasDisallowedInlineComment(line)) {
        findings.push(
          Object.freeze({
            rule: "zero-workflow-comments",
            severity,
            file: normalized,
            line: i + 1,
            actual: 1,
            limit: 0,
            message:
              "Workflow/action YAML must contain zero comments or inline suppressions (excluding third-party 40-hex SHA version tags).",
          }),
        );
      }
    }
  }
  return findings;
}

export function evaluateWorkflowLineCount(
  files: readonly FileContentInput[],
  maxWorkflowLines = 0,
): readonly WorkflowStructuralFinding[] {
  if (maxWorkflowLines <= 0) return [];
  const findings: WorkflowStructuralFinding[] = [];

  for (const file of files) {
    const normalized = normalizePath(file.path);
    if (!isWorkflowFile(normalized)) continue;
    const lineCount = file.content.split(/\r?\n/u).length;
    if (lineCount > maxWorkflowLines) {
      findings.push(
        Object.freeze({
          rule: "max-workflow-lines",
          severity: "error",
          file: normalized,
          line: 1,
          actual: lineCount,
          limit: maxWorkflowLines,
          name: normalized,
          message: `Workflow has ${String(lineCount)} lines (max ${String(maxWorkflowLines)}); decompose into modular workflows or composite actions.`,
        }),
      );
    }
  }
  return findings;
}
