import type { RatchetMode } from "#shared/kernel/index.ts";
import { extractDelimitedBlocks } from "#shared/runtime/index.ts";

import type { FileContentInput } from "./param-scanner.ts";
import {
  evaluateWorkflowComments,
  evaluateWorkflowLineCount,
} from "./workflow-comment-scanner.ts";
import type { WorkflowStructuralFinding } from "./workflow-finding.ts";
import { evaluateIfFormatPacking } from "./workflow-format-packing-scanner.ts";

export {
  evaluateIfFormatPacking,
  evaluateWorkflowComments,
  evaluateWorkflowLineCount,
  type WorkflowStructuralFinding,
};

const WORKFLOW_FILE_RE = /^\.github\/workflows\/[^/]+\.ya?ml$/u;
const ACTION_FILE_RE = /^\.github\/actions\/.+\/action\.ya?ml$/u;
const ENV_KEY_BLOCK_RE =
  /^([ \t]+)([A-Z0-9_]+)[ \t]*:[ \t]*([|>][-+]?)[ \t]*(?:#.*)?$/u;
const IF_LINE_RE = /^([ \t]*(?:-[ \t]+)?)if[ \t]*:([^\r\n]*)$/u;
const KEY_VALUE_LINE_RE =
  /^([ \t]*(?:-[ \t]+)?)([A-Za-z0-9_.-]+)[ \t]*:([^\r\n]*)$/u;
const SHELL_LINE_INDICATOR_PATTERNS: readonly RegExp[] = [
  /^#!\//u,
  /^set[ \t]+-[a-zA-Z]*[euo]/u,
  /^(?:function[ \t]+[a-zA-Z_]|[a-zA-Z_][a-zA-Z0-9_]*[ \t]*\(\)[ \t]*\{)/u,
  /\b(?:eval|bash[ \t]+-c|source[ \t]+<\()/u,
];
const SHELL_CONTROL_START_RE = /^(?:if|for|while|case)[ \t]+/u;
const SHELL_CONTROL_CLAUSE_RE = /;[ \t]*(?:then|do|in)\b/u;
const KEY_VALUE_DATA_LINE_RE = /^[a-z0-9_.-]+=\S/u;
const LOGICAL_OP_RE = /&&|\|\|/gu;
const FROM_JSON_RE = /\bfromJSON\s*\(/u;
const SKIPPED_EXPRESSION_KEYS = new Set([
  "run",
  "script",
  "description",
  "matrix",
  "include",
  "exclude",
]);

function normalizePath(filePath: string): string {
  return filePath.replace(/\\/gu, "/").replace(/^\.\//u, "");
}

const isWorkflowOrAction = (p: string): boolean =>
  WORKFLOW_FILE_RE.test(p) || ACTION_FILE_RE.test(p);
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

function isShellScriptIndicatorLine(line: string): boolean {
  if (SHELL_LINE_INDICATOR_PATTERNS.some((pattern) => pattern.test(line))) {
    return true;
  }
  const startMatch = SHELL_CONTROL_START_RE.exec(line);
  if (!startMatch) return false;
  const clauseMatch = SHELL_CONTROL_CLAUSE_RE.exec(
    line.slice(startMatch[0].length),
  );
  return clauseMatch !== null && clauseMatch.index > 0;
}

function isExecutableEnvBlock(blockLines: readonly string[]): boolean {
  const nonEmpty = blockLines.filter((line) => line.length > 0);
  if (nonEmpty.length === 0) {
    return false;
  }
  if (nonEmpty.some((line) => isShellScriptIndicatorLine(line))) {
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

function recordExpressionFindings(params: {
  readonly normalized: string;
  readonly lineNumber: number;
  readonly keyLabel: string;
  readonly expression: string;
  readonly maxIfOperators: number;
  readonly findings: WorkflowStructuralFinding[];
}): void {
  const {
    normalized,
    lineNumber,
    keyLabel,
    expression,
    maxIfOperators,
    findings,
  } = params;
  const opCount = expression.match(LOGICAL_OP_RE)?.length ?? 0;
  if (opCount > maxIfOperators) {
    findings.push(
      Object.freeze({
        rule: "max-if-operators",
        severity: "error",
        file: normalized,
        line: lineNumber,
        actual: opCount,
        limit: maxIfOperators,
        name: keyLabel,
        message: `${keyLabel}: expression has ${String(opCount)} logical operators (max ${String(maxIfOperators)}); move complex routing into a typed gate job.`,
      }),
    );
  }
  if (FROM_JSON_RE.test(expression)) {
    findings.push(
      Object.freeze({
        rule: "ban-if-fromjson",
        severity: "error",
        file: normalized,
        line: lineNumber,
        actual: 1,
        limit: 0,
        name: keyLabel,
        message: `${keyLabel}: expression uses fromJSON(...); move list matching or structured parsing into a typed gate job or flat outputs.`,
      }),
    );
  }
}

function scanNonIfExpressionValue(params: {
  readonly normalized: string;
  readonly lineNumber: number;
  readonly keyLabel: string;
  readonly rawValue: string;
  readonly maxIfOperators: number;
  readonly findings: WorkflowStructuralFinding[];
}): void {
  const {
    normalized,
    lineNumber,
    keyLabel,
    rawValue,
    maxIfOperators,
    findings,
  } = params;
  for (const inner of extractDelimitedBlocks(rawValue, "${{", "}}")) {
    recordExpressionFindings({
      normalized,
      lineNumber,
      keyLabel,
      expression: inner,
      maxIfOperators,
      findings,
    });
  }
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
    let matrixIndent = -1;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      const trimmed = line.trim();
      if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
      const indent = indentOf(line);

      if (matrixIndent >= 0 && indent <= matrixIndent) {
        matrixIndent = -1;
      }

      const ifMatch = IF_LINE_RE.exec(line);
      if (ifMatch) {
        const keyIndent = ifMatch[1]?.length ?? 0;
        const tail = (ifMatch[2] ?? "").trim();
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
        recordExpressionFindings({
          normalized,
          lineNumber: i + 1,
          keyLabel: "if",
          expression,
          maxIfOperators,
          findings,
        });
        i = nextIndex - 1;
        continue;
      }

      const kvMatch = KEY_VALUE_LINE_RE.exec(line);
      if (!kvMatch) continue;
      const keyIndent = kvMatch[1]?.length ?? 0;
      const keyName = kvMatch[2] ?? "";
      const tail = (kvMatch[3] ?? "").trim();

      if (keyName === "matrix") {
        matrixIndent = indent;
        continue;
      }
      if (matrixIndent >= 0) continue;

      const isBlockScalar = /^[|>][-+]?(?:\s+#.*)?$/u.test(tail);
      if (SKIPPED_EXPRESSION_KEYS.has(keyName)) {
        if (isBlockScalar) {
          const skipped = collectBlockScalar(lines, i + 1, keyIndent);
          i = skipped.nextIndex - 1;
        }
        continue;
      }

      let rawValue = tail;
      let nextIndex = i + 1;
      if (isBlockScalar) {
        const collected = collectBlockScalar(lines, i + 1, keyIndent);
        rawValue = collected.blockLines.join(" ");
        nextIndex = collected.nextIndex;
      } else if (tail.includes("${{")) {
        const collected = collectBlockScalar(lines, i + 1, keyIndent);
        if (collected.blockLines.length > 0) {
          rawValue = `${tail} ${collected.blockLines.join(" ")}`.trim();
          nextIndex = collected.nextIndex;
        }
      }

      if (rawValue.includes("${{")) {
        scanNonIfExpressionValue({
          normalized,
          lineNumber: i + 1,
          keyLabel: keyName,
          rawValue,
          maxIfOperators,
          findings,
        });
      }
      if (isBlockScalar || nextIndex > i + 1) {
        i = nextIndex - 1;
      }
    }
  }
  return findings;
}
