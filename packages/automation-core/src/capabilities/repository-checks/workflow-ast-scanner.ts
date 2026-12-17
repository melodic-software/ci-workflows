/**
 * Pure-TS structural guardrails for GitHub Actions workflows and composite actions.
 * Enforces:
 * - `banEnvScripts`: blocks shell scripts smuggled inside multiline `env:` blocks
 * - `maxIfOperators`: caps logical operators and bans `fromJSON(...)` in `if:` expressions
 * - `maxWorkflowInputs` / `maxActionInputs`: caps `workflow_call.inputs` & `action.yml` `inputs:`
 * - `zeroWorkflowComments`: blocks YAML comments & inline ignores (carving out SHA `# vX.Y.Z` pins)
 * - `maxWorkflowLines`: caps workflow line length monotonically
 * Zero filesystem, process, or network imports.
 */

import type { RatchetMode } from "#shared/kernel/index.ts";

import type { FileContentInput } from "./param-scanner.ts";

export interface WorkflowStructuralFinding {
  readonly rule:
    | "ban-env-scripts"
    | "max-if-operators"
    | "ban-if-fromjson"
    | "max-workflow-inputs"
    | "max-action-inputs"
    | "zero-workflow-comments"
    | "max-workflow-lines";
  readonly severity: "error" | "warning";
  readonly file: string;
  readonly line: number;
  readonly actual: number;
  readonly limit: number;
  readonly name?: string;
  readonly message: string;
}

const WORKFLOW_FILE_RE = /^\.github\/workflows\/[^/]+\.ya?ml$/u;
const ACTION_FILE_RE = /^\.github\/actions\/.+\/action\.ya?ml$/u;
const SYNC_MANAGED_CALLER_WORKFLOWS = new Set([
  ".github/workflows/pr-check-managed-files.yml",
  ".github/workflows/pr-check-managed-files-hosted.yml",
  ".github/workflows/pr-automerge-dependabot.yml",
  ".github/workflows/pr-automerge-dependabot-hosted.yml",
]);
const SYNC_MANAGED_MARKER =
  "# SYNC-MANAGED FILE: DO NOT EDIT IN THE CONSUMING REPOSITORY.";
const SHA_PIN_COMMENT_RE =
  /@[0-9a-f]{40}\s+#\s*v?[0-9]+(?:\.[0-9]+)*(?:[.-][A-Za-z0-9._-]+)?\s*$/u;
const ENV_KEY_BLOCK_RE = /^(\s+)([A-Z0-9_]+)\s*:\s*([|>][-+]?)\s*(?:#.*)?$/u;
const IF_LINE_RE = /^(\s+(?:-\s+)?)if\s*:\s*(.*)$/u;
const SHELL_SCRIPT_INDICATOR_RE =
  /(?:^#!\/|^\s*set\s+-[a-zA-Z]*[euo]|^\s*(?:function\s+[a-zA-Z_]|[a-zA-Z_][a-zA-Z0-9_]*\s*\(\)\s*\{)|^\s*(?:if|for|while|case)\s+.+;\s*(?:then|do|in)\b|\b(?:eval|bash\s+-c|source\s+<\())/mu;
const KEY_VALUE_DATA_LINE_RE = /^[a-z0-9_.-]+=\S/u;
const LOGICAL_OP_RE = /&&|\|\|/gu;
const FROM_JSON_RE = /\bfromJSON\s*\(/u;
const CANONICAL_CONTRACT_ONLY_FROM_JSON_RE =
  /\bcontains\(\s*fromJSON\(\s*'\["labeled","unlabeled"\]'\s*\)\s*,\s*github\.event\.action\s*\)/gu;

function normalizePath(filePath: string): string {
  return filePath.replace(/\\/gu, "/").replace(/^\.\//u, "");
}
const isWorkflowFile = (p: string): boolean => WORKFLOW_FILE_RE.test(p);
const isActionFile = (p: string): boolean => ACTION_FILE_RE.test(p);
const isWorkflowOrAction = (p: string): boolean =>
  isWorkflowFile(p) || isActionFile(p);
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

function isExecutableEnvBlock(blockLines: readonly string[]): boolean {
  const nonEmpty = blockLines.filter((line) => line.length > 0);
  if (nonEmpty.length === 0) {
    return false;
  }
  const joined = nonEmpty.join("\n");
  if (SHELL_SCRIPT_INDICATOR_RE.test(joined)) {
    return true;
  }
  if (nonEmpty.length > 15) {
    const allKeyValueData = nonEmpty.every((line) =>
      KEY_VALUE_DATA_LINE_RE.test(line),
    );
    return !allKeyValueData;
  }
  return false;
}

export function evaluateEnvScripts(
  files: readonly FileContentInput[],
  mode: RatchetMode = "error",
): readonly WorkflowStructuralFinding[] {
  if (mode === "off") return [];
  const severity: "error" | "warning" = mode === "warn" ? "warning" : "error";
  const findings: WorkflowStructuralFinding[] = [];

  for (const file of files) {
    const normalized = normalizePath(file.path);
    if (!isWorkflowOrAction(normalized)) continue;
    const lines = file.content.split(/\r?\n/u);
    let inEnvIndent = -1;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      const trimmed = line.trim();
      if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
      const indent = indentOf(line);

      if (inEnvIndent >= 0 && indent <= inEnvIndent) {
        inEnvIndent = -1;
      }
      if (/^(?:-\s+)?env\s*:\s*(?:#.*)?$/u.test(trimmed)) {
        inEnvIndent = indent;
        continue;
      }
      if (inEnvIndent < 0) continue;

      const match = ENV_KEY_BLOCK_RE.exec(line);
      if (!match) continue;
      const keyIndent = match[1]?.length ?? 0;
      const envKey = match[2] ?? "ENV";
      const { blockLines, nextIndex } = collectBlockScalar(
        lines,
        i + 1,
        keyIndent,
      );
      if (isExecutableEnvBlock(blockLines)) {
        const nonEmptyCount = blockLines.filter(
          (entry) => entry.length > 0,
        ).length;
        findings.push(
          Object.freeze({
            rule: "ban-env-scripts",
            severity,
            file: normalized,
            line: i + 1,
            actual: nonEmptyCount,
            limit: 0,
            name: envKey,
            message: `env.${envKey} embeds an executable script (${String(nonEmptyCount)} lines); extract it to a tested action or script file.`,
          }),
        );
      }
      i = nextIndex - 1;
    }
  }
  return findings;
}

export function evaluateWorkflowIfComplexity(
  files: readonly FileContentInput[],
  maxIfOperators = 0,
): readonly WorkflowStructuralFinding[] {
  if (maxIfOperators <= 0) return [];
  const findings: WorkflowStructuralFinding[] = [];

  for (const file of files) {
    const normalized = normalizePath(file.path);
    if (!isWorkflowOrAction(normalized)) continue;
    const lines = file.content.split(/\r?\n/u);

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      const match = IF_LINE_RE.exec(line);
      if (!match) continue;
      const keyIndent = match[1]?.length ?? 0;
      const tail = (match[2] ?? "").trim();
      let expression = tail;
      let nextIndex = i + 1;

      if (/^[|>][-+]?(?:\s+#.*)?$/u.test(tail)) {
        const collected = collectBlockScalar(lines, i + 1, keyIndent);
        expression = collected.blockLines.join(" ");
        nextIndex = collected.nextIndex;
      } else {
        const collected = collectBlockScalar(lines, i + 1, keyIndent);
        if (collected.blockLines.length > 0) {
          expression = `${tail} ${collected.blockLines.join(" ")}`.trim();
          nextIndex = collected.nextIndex;
        }
      }

      const opCount = expression.match(LOGICAL_OP_RE)?.length ?? 0;
      if (opCount > maxIfOperators) {
        findings.push(
          Object.freeze({
            rule: "max-if-operators",
            severity: "error",
            file: normalized,
            line: i + 1,
            actual: opCount,
            limit: maxIfOperators,
            message: `if: expression has ${String(opCount)} logical operators (max ${String(maxIfOperators)}); move complex routing into a typed gate job.`,
          }),
        );
      }
      if (
        FROM_JSON_RE.test(
          expression.replace(CANONICAL_CONTRACT_ONLY_FROM_JSON_RE, ""),
        )
      ) {
        findings.push(
          Object.freeze({
            rule: "ban-if-fromjson",
            severity: "error",
            file: normalized,
            line: i + 1,
            actual: 1,
            limit: 0,
            message:
              "if: expression uses fromJSON(...); move list matching into a typed gate job.",
          }),
        );
      }
      i = nextIndex - 1;
    }
  }
  return findings;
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
      if (
        /^[|>][-+]?\s*(?:#.*)?$/u.test(
          trimmed.slice(trimmed.indexOf(":") + 1).trim(),
        )
      ) {
        if (trimmed.includes(":") && !trimmed.startsWith("#")) {
          blockIndent = indent;
        }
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
