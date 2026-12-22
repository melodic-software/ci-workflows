/**
 * Pure-TS file scanners for policy ratchets (`contextBudgetsKb`, `maxInlineRunLines`,
 * YAML literal block counting, plus re-exports for BiDi and parameter-count scanners).
 * Zero filesystem, process, or network imports.
 */

import {
  BYTES_PER_KB,
  CHECK_SEVERITIES,
  type ExactContextBudget,
} from "#shared/kernel/index.ts";
import { utf8ByteLength } from "#shared/runtime/index.ts";

import { type BidiFinding, evaluateBidiUnicode } from "./bidi-unicode.ts";
import {
  evaluateFunctionParams,
  type FileContentInput,
  type FunctionParamsFinding,
} from "./param-scanner.ts";

export {
  type BidiFinding,
  evaluateBidiUnicode,
  evaluateFunctionParams,
  type FileContentInput,
  type FunctionParamsFinding,
};

export const DEFAULT_RATCHETS = Object.freeze({
  maxInlineRunLines: 25,
  maxInlineScriptLines: 15,
  maxParams: 5,
  bidiUnicode: "error" as const,
  bidiUnicodeExclude: Object.freeze([] as readonly string[]),
  noDeepParentTraversal: "error" as const,
  cantFailTests: "error" as const,
  banEnvScripts: "error" as const,
  maxIfOperators: 0,
  banIfFormatPacking: "error" as const,
  maxWorkflowInputs: 0,
  maxWorkflowInputsByFile: Object.freeze(
    {} as Readonly<Record<string, number>>,
  ),
  maxActionInputs: 0,
  zeroWorkflowComments: "off" as const,
  maxWorkflowLines: 0,
  requireJobTimeout: "off" as const,
  requireShaPins: "off" as const,
  requireShaPinsStrict: false,
  banLegacyGithubJs: "off" as const,
  contextBudgetsKb: Object.freeze({
    "AGENTS.md": 8,
    prompts: 3,
    spokes: 5,
  }),
  contextBudgets: Object.freeze(
    {} as Readonly<Record<string, ExactContextBudget>>,
  ),
});

export interface ContextBudgetFinding {
  readonly rule: "context-budget";
  readonly severity: "error";
  readonly file: string;
  readonly actualBytes: number;
  readonly maxBytes?: number;
  readonly actualLines?: number;
  readonly maxLines?: number;
  readonly message: string;
}

export interface InlineRunLinesFinding {
  readonly rule: "max-inline-run-lines";
  readonly file: string;
  readonly line: number;
  readonly actual: number;
  readonly limit: number;
  readonly message: string;
}

const WORKFLOW_OR_ACTION_RE =
  /^(?:\.github\/workflows\/[^/]+\.ya?ml|\.github\/actions\/.+\/action\.ya?ml)$/u;
const CAPABILITY_SPOKE_RE =
  /^packages\/automation-core\/src\/capabilities\/[^/]+\/README\.md$/u;
const CAPABILITY_DOC_RE =
  /^packages\/automation-core\/src\/capabilities\/[^/]+\/[^/]+\.md$/u;

function countPhysicalLines(text: string): number {
  if (text.length === 0) return 0;
  const normalized = text.replace(/\r\n/gu, "\n").replace(/\n$/u, "");
  return normalized.length === 0 ? 0 : normalized.split("\n").length;
}

function resolveBudgetTarget(
  normalizedPath: string,
  budgetsKb: Readonly<Record<string, number>>,
): { readonly limitKb: number | undefined; readonly category: string } {
  if (
    normalizedPath === "AGENTS.md" ||
    normalizedPath === "CLAUDE.md" ||
    normalizedPath.endsWith("/AGENTS.md")
  ) {
    const exact = budgetsKb[normalizedPath];
    return {
      limitKb: exact ?? budgetsKb["AGENTS.md"],
      category: exact === undefined ? "AGENTS.md" : normalizedPath,
    };
  }
  if (CAPABILITY_SPOKE_RE.test(normalizedPath)) {
    return { limitKb: budgetsKb.spokes, category: "spokes" };
  }
  if (
    /^\.github\/prompts\/[^/]+\.md$/u.test(normalizedPath) ||
    (CAPABILITY_DOC_RE.test(normalizedPath) &&
      !normalizedPath.endsWith("/README.md"))
  ) {
    return { limitKb: budgetsKb.prompts, category: "prompts" };
  }
  if (typeof budgetsKb[normalizedPath] === "number") {
    return { limitKb: budgetsKb[normalizedPath], category: normalizedPath };
  }
  return { limitKb: undefined, category: "" };
}

function resolveExactBudget(
  normalizedPath: string,
  contextBudgets: Readonly<Record<string, ExactContextBudget>>,
): { readonly category: string; readonly rule: ExactContextBudget } | null {
  const direct = contextBudgets[normalizedPath];
  if (direct !== undefined) {
    return { category: normalizedPath, rule: direct };
  }
  const agentsRule = contextBudgets["AGENTS.md"];
  if (normalizedPath.endsWith("/AGENTS.md") && agentsRule !== undefined) {
    return { category: "AGENTS.md", rule: agentsRule };
  }
  return null;
}

function evaluateExactBudget(
  normalized: string,
  content: string,
  actualBytes: number,
  exact: { readonly category: string; readonly rule: ExactContextBudget },
): readonly ContextBudgetFinding[] {
  const hits: ContextBudgetFinding[] = [];
  const { maxBytes, maxLines } = exact.rule;
  if (typeof maxBytes === "number" && maxBytes >= 1 && actualBytes > maxBytes) {
    hits.push(
      Object.freeze({
        rule: "context-budget" as const,
        severity: CHECK_SEVERITIES.ERROR,
        file: normalized,
        actualBytes,
        maxBytes,
        message: `${exact.category} budget exceeded: ${String(actualBytes)} bytes > ${String(maxBytes)} bytes`,
      }),
    );
  }
  if (typeof maxLines === "number" && maxLines >= 1) {
    const actualLines = countPhysicalLines(content);
    if (actualLines > maxLines) {
      hits.push(
        Object.freeze({
          rule: "context-budget" as const,
          severity: CHECK_SEVERITIES.ERROR,
          file: normalized,
          actualBytes,
          actualLines,
          maxLines,
          message: `${exact.category} line budget exceeded: ${String(actualLines)} lines > ${String(maxLines)} lines`,
        }),
      );
    }
  }
  return hits;
}

/**
 * Enforce KB and exact byte/line budgets on `AGENTS.md` / `CLAUDE.md`, prompts,
 * capability `README.md` spokes, and explicitly targeted files.
 */
export function evaluateContextBudgets(
  files: readonly FileContentInput[],
  budgetsKb: Readonly<
    Record<string, number>
  > = DEFAULT_RATCHETS.contextBudgetsKb,
  contextBudgets: Readonly<
    Record<string, ExactContextBudget>
  > = DEFAULT_RATCHETS.contextBudgets,
): readonly ContextBudgetFinding[] {
  const findings: ContextBudgetFinding[] = [];
  for (const file of files) {
    const normalized = file.path.replaceAll("\\", "/").replace(/^\.\//u, "");
    const actualBytes = utf8ByteLength(file.content);
    const exact = resolveExactBudget(normalized, contextBudgets);
    if (exact !== null) {
      findings.push(
        ...evaluateExactBudget(normalized, file.content, actualBytes, exact),
      );
      continue;
    }
    const target = resolveBudgetTarget(normalized, budgetsKb);
    if (typeof target.limitKb !== "number" || target.limitKb < 1) continue;
    const maxBytes = target.limitKb * BYTES_PER_KB;
    if (actualBytes > maxBytes) {
      findings.push(
        Object.freeze({
          rule: "context-budget" as const,
          severity: CHECK_SEVERITIES.ERROR,
          file: normalized,
          actualBytes,
          maxBytes,
          message: `${target.category} budget exceeded: ${String(actualBytes)} bytes > ${String(maxBytes)} bytes (${String(target.limitKb)} KB)`,
        }),
      );
    }
  }
  return Object.freeze(findings);
}

function measureYamlLiteralBlock(
  lines: readonly string[],
  startIndex: number,
  keyIndent: number,
): { readonly nonEmptyLines: number; readonly endIndex: number } {
  let blockIndent = -1;
  let nonEmptyLines = 0;
  let j = startIndex + 1;
  for (; j < lines.length; j += 1) {
    const body = lines[j] ?? "";
    if (body.trim() === "") continue;
    const indent = (/^(\s*)/u.exec(body)?.[1] ?? "").length;
    if (indent <= keyIndent) break;
    if (blockIndent === -1) blockIndent = indent;
    if (indent < blockIndent) break;
    nonEmptyLines += 1;
  }
  return { nonEmptyLines, endIndex: j - 1 };
}

/**
 * Shared scanner for YAML literal `run:` or `script:` blocks in workflows and composite actions.
 */
export function scanWorkflowLiteralBlocks(params: {
  readonly files: readonly FileContentInput[];
  readonly keyPattern: RegExp;
  readonly limit: number;
  readonly onExceed: (match: {
    readonly file: string;
    readonly line: number;
    readonly actual: number;
    readonly limit: number;
  }) => void;
}): void {
  for (const file of params.files) {
    const normalized = file.path.replaceAll("\\", "/");
    if (!WORKFLOW_OR_ACTION_RE.test(normalized)) continue;
    const lines = file.content.split(/\r?\n/u);
    for (let i = 0; i < lines.length; i += 1) {
      const match = params.keyPattern.exec(lines[i] ?? "");
      if (!match) continue;
      const measured = measureYamlLiteralBlock(
        lines,
        i,
        (match[1] ?? "").length,
      );
      if (measured.nonEmptyLines > params.limit) {
        params.onExceed({
          file: normalized,
          line: i + 1,
          actual: measured.nonEmptyLines,
          limit: params.limit,
        });
      }
      i = measured.endIndex;
    }
  }
}

/**
 * Scan workflow and composite-action YAML files for multiline inline `run:` blocks exceeding `maxInlineRunLines`.
 */
export function evaluateInlineRunLines(
  files: readonly FileContentInput[],
  maxInlineRunLines = 25,
): readonly InlineRunLinesFinding[] {
  const findings: InlineRunLinesFinding[] = [];
  scanWorkflowLiteralBlocks({
    files,
    keyPattern: /^(\s*)(?:-\s+)?run:\s*[|>][+-]?\s*(?:#.*)?$/u,
    limit: maxInlineRunLines,
    onExceed: (m) => {
      findings.push(
        Object.freeze({
          rule: "max-inline-run-lines" as const,
          file: m.file,
          line: m.line,
          actual: m.actual,
          limit: m.limit,
          message: `inline run block has ${String(m.actual)} non-empty lines (max ${String(m.limit)})`,
        }),
      );
    },
  });
  return Object.freeze(findings);
}
