/**
 * Pure-TS input-arity scanner for GitHub Actions `workflow_call` and composite `action.yml`.
 * Exempts manual `workflow_dispatch.inputs` UI forms. Zero filesystem/network imports.
 */

import type { FileContentInput } from "./param-scanner.ts";
import type { WorkflowStructuralFinding } from "./workflow-ast-scanner.ts";

const WORKFLOW_FILE_RE = /^\.github\/workflows\/[^/]+\.ya?ml$/u;
const ACTION_FILE_RE = /^\.github\/actions\/.+\/action\.ya?ml$/u;

const normalizePath = (filePath: string): string =>
  filePath.replace(/\\/gu, "/").replace(/^\.\//u, "");
const indentOf = (line: string): number =>
  line.length - line.trimStart().length;

function countChildKeysAtIndent(
  lines: readonly string[],
  startIndex: number,
  parentIndent: number,
): number {
  let childIndent = -1;
  let count = 0;
  for (let i = startIndex; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const indent = indentOf(line);
    if (indent <= parentIndent) break;
    if (childIndent < 0) childIndent = indent;
    if (indent === childIndent && /^[A-Za-z0-9_-]+\s*:/u.test(trimmed)) {
      count += 1;
    }
  }
  return count;
}

function scanWorkflowCallInputs(
  file: string,
  lines: readonly string[],
  limit: number,
): WorkflowStructuralFinding | null {
  let inCallIndent = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const indent = indentOf(line);
    if (inCallIndent >= 0 && indent <= inCallIndent) inCallIndent = -1;
    if (indent > 0 && /^workflow_call\s*:\s*(?:#.*)?$/u.test(trimmed)) {
      inCallIndent = indent;
      continue;
    }
    if (inCallIndent >= 0 && /^inputs\s*:\s*(?:#.*)?$/u.test(trimmed)) {
      const count = countChildKeysAtIndent(lines, i + 1, indent);
      if (count <= limit) return null;
      return Object.freeze({
        rule: "max-workflow-inputs",
        severity: "error",
        file,
        line: i + 1,
        actual: count,
        limit,
        name: "workflow_call.inputs",
        message: `workflow_call declares ${String(count)} inputs (max ${String(limit)}); consolidate static config in automation.json or options-json.`,
      });
    }
  }
  return null;
}

function scanActionInputs(
  file: string,
  lines: readonly string[],
  limit: number,
): WorkflowStructuralFinding | null {
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (indentOf(line) !== 0 || !/^inputs\s*:\s*(?:#.*)?$/u.test(line.trim())) {
      continue;
    }
    const count = countChildKeysAtIndent(lines, i + 1, 0);
    if (count <= limit) return null;
    return Object.freeze({
      rule: "max-action-inputs",
      severity: "error",
      file,
      line: i + 1,
      actual: count,
      limit,
      name: "action.inputs",
      message: `Composite action declares ${String(count)} inputs (max ${String(limit)}); consolidate via automation.json or payload-file.`,
    });
  }
  return null;
}

export function evaluateWorkflowAndActionInputs(
  files: readonly FileContentInput[],
  maxWorkflowInputs = 0,
  maxActionInputs = 0,
  maxWorkflowInputsByFile: Readonly<Record<string, number>> = {},
): readonly WorkflowStructuralFinding[] {
  if (
    maxWorkflowInputs <= 0 &&
    maxActionInputs <= 0 &&
    Object.keys(maxWorkflowInputsByFile).length === 0
  ) {
    return [];
  }
  const findings: WorkflowStructuralFinding[] = [];
  for (const file of files) {
    const normalized = normalizePath(file.path);
    const lines = file.content.split(/\r?\n/u);
    const workflowLimit =
      maxWorkflowInputsByFile[normalized] ?? maxWorkflowInputs;
    if (workflowLimit > 0 && WORKFLOW_FILE_RE.test(normalized)) {
      const finding = scanWorkflowCallInputs(normalized, lines, workflowLimit);
      if (finding) findings.push(finding);
    }
    if (maxActionInputs > 0 && ACTION_FILE_RE.test(normalized)) {
      const finding = scanActionInputs(normalized, lines, maxActionInputs);
      if (finding) findings.push(finding);
    }
  }
  return findings;
}
