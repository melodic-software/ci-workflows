/**
 * Pure-JS file scanners for `.factory.json` `checks.ratchets`:
 * - `bidiUnicode`: detects BiDi / trojan-source Unicode control characters.
 * - `contextBudgetsKb`: enforces KB byte budgets on `AGENTS.md`, prompts, and slice spokes.
 * - `maxInlineRunLines`: enforces line caps on workflow/action YAML inline `run:` blocks.
 * - `maxParams`: enforces function parameter count caps on JS/TS/Python/Go functions.
 * Zero filesystem, process, or network imports.
 */

import { BYTES_PER_KB, CHECK_SEVERITIES } from "../../shared/constants.mjs";

export const BIDI_UNICODE_REGEX =
  /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/u;

export const DEFAULT_RATCHETS = Object.freeze({
  maxInlineRunLines: 25,
  maxParams: 5,
  bidiUnicode: /** @type {const} */ ("error"),
  contextBudgetsKb: Object.freeze({
    "AGENTS.md": 8,
    prompts: 3,
    spokes: 5,
  }),
});

/**
 * @param {string} text
 * @returns {number}
 */
function utf8Bytes(text) {
  return new TextEncoder().encode(text).byteLength;
}

/**
 * Scan text files for BiDi / trojan-source control characters.
 * @param {readonly { readonly path: string; readonly content: string }[]} files
 * @param {"off" | "warn" | "error"} [mode]
 */
export function evaluateBidiUnicode(files, mode = "error") {
  if (mode === "off") return Object.freeze([]);
  /** @type {{ readonly rule: "bidi-unicode"; readonly severity: "error" | "warning"; readonly file: string; readonly line: number; readonly message: string }[]} */
  const findings = [];
  const severity = mode === "warn" ? "warning" : "error";
  for (const file of files) {
    if (!BIDI_UNICODE_REGEX.test(file.content)) continue;
    const lines = file.content.split(/\r?\n/u);
    for (let i = 0; i < lines.length; i += 1) {
      const match = BIDI_UNICODE_REGEX.exec(lines[i] ?? "");
      if (match) {
        const cp = match[0].codePointAt(0)?.toString(16).toUpperCase() ?? "";
        findings.push(
          Object.freeze({
            rule: "bidi-unicode",
            severity,
            file: file.path,
            line: i + 1,
            message: `BiDi Unicode control character U+${cp.padStart(4, "0")} detected`,
          }),
        );
      }
    }
  }
  return Object.freeze(findings);
}

/**
 * Enforce KB byte budgets on `AGENTS.md` / `CLAUDE.md`, prompts, and slice `README.md` spokes.
 * @param {readonly { readonly path: string; readonly content: string }[]} files
 * @param {Readonly<Record<string, number>>} [budgetsKb]
 */
export function evaluateContextBudgets(
  files,
  budgetsKb = DEFAULT_RATCHETS.contextBudgetsKb,
) {
  /** @type {{ readonly rule: "context-budget"; readonly severity: "error"; readonly file: string; readonly actualBytes: number; readonly maxBytes: number; readonly message: string }[]} */
  const findings = [];
  const agentsKb = budgetsKb["AGENTS.md"];
  const promptsKb = budgetsKb.prompts;
  const spokesKb = budgetsKb.spokes;

  for (const file of files) {
    const normalized = file.path.replaceAll("\\", "/");
    /** @type {number | undefined} */
    let limitKb;
    let category = "";
    if (
      normalized === "AGENTS.md" ||
      normalized === "CLAUDE.md" ||
      normalized.endsWith("/AGENTS.md")
    ) {
      limitKb = agentsKb;
      category = "AGENTS.md";
    } else if (
      /^packages\/factory-core\/src\/slices\/[^/]+\/README\.md$/u.test(
        normalized,
      )
    ) {
      limitKb = spokesKb;
      category = "spokes";
    } else if (
      /^\.github\/prompts\/[^/]+\.md$/u.test(normalized) ||
      (/^packages\/factory-core\/src\/slices\/[^/]+\/[^/]+\.md$/u.test(
        normalized,
      ) &&
        !normalized.endsWith("/README.md"))
    ) {
      limitKb = promptsKb;
      category = "prompts";
    }
    if (typeof limitKb !== "number" || limitKb < 1) continue;
    const maxBytes = limitKb * BYTES_PER_KB;
    const actualBytes = utf8Bytes(file.content);
    if (actualBytes > maxBytes) {
      findings.push(
        Object.freeze({
          rule: "context-budget",
          severity: CHECK_SEVERITIES.ERROR,
          file: normalized,
          actualBytes,
          maxBytes,
          message: `${category} budget exceeded: ${String(actualBytes)} bytes > ${String(maxBytes)} bytes (${String(limitKb)} KB)`,
        }),
      );
    }
  }
  return Object.freeze(findings);
}

/**
 * Scan workflow and composite-action YAML files for multiline inline `run:` blocks exceeding `maxInlineRunLines`.
 * @param {readonly { readonly path: string; readonly content: string }[]} files
 * @param {number} [maxInlineRunLines]
 */
export function evaluateInlineRunLines(files, maxInlineRunLines = 25) {
  /** @type {{ readonly rule: "max-inline-run-lines"; readonly file: string; readonly line: number; readonly actual: number; readonly limit: number; readonly message: string }[]} */
  const findings = [];
  for (const file of files) {
    const normalized = file.path.replaceAll("\\", "/");
    if (
      !/^\.github\/workflows\/[^/]+\.ya?ml$/u.test(normalized) &&
      !/^\.github\/actions\/.+\/action\.ya?ml$/u.test(normalized)
    ) {
      continue;
    }
    const lines = file.content.split(/\r?\n/u);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      const match = /^(\s*)(?:-\s+)?run:\s*[|>][+-]?\s*(?:#.*)?$/u.exec(line);
      if (!match) continue;
      const keyIndent = (match[1] ?? "").length;
      const startLine = i + 1;
      let blockIndent = -1;
      let nonEmptyLines = 0;
      let j = i + 1;
      for (; j < lines.length; j += 1) {
        const body = lines[j] ?? "";
        if (body.trim() === "") continue;
        const indentMatch = /^(\s*)/u.exec(body);
        const indent = (indentMatch?.[1] ?? "").length;
        if (indent <= keyIndent) break;
        if (blockIndent === -1) blockIndent = indent;
        if (indent < blockIndent) break;
        nonEmptyLines += 1;
      }
      if (nonEmptyLines > maxInlineRunLines) {
        findings.push(
          Object.freeze({
            rule: "max-inline-run-lines",
            file: normalized,
            line: startLine,
            actual: nonEmptyLines,
            limit: maxInlineRunLines,
            message: `inline run block has ${String(nonEmptyLines)} non-empty lines (max ${String(maxInlineRunLines)})`,
          }),
        );
      }
      i = j - 1;
    }
  }
  return Object.freeze(findings);
}

/**
 * Count top-level comma-separated parameters in a parameter list, ignoring nested delimiters and Python `self`/`cls`.
 * @param {string} paramText
 * @param {boolean} isPython
 * @returns {number}
 */
function countParameters(paramText, isPython) {
  const trimmed = paramText.trim();
  if (trimmed === "") return 0;
  /** @type {string[]} */
  const parts = [];
  let depth = 0;
  let quote = "";
  let current = "";
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i] ?? "";
    if (quote !== "") {
      current += ch;
      if (ch === "\\" && i + 1 < trimmed.length) {
        current += trimmed[i + 1] ?? "";
        i += 1;
      } else if (ch === quote) {
        quote = "";
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      current += ch;
    } else if (ch === "(" || ch === "[" || ch === "{" || ch === "<") {
      depth += 1;
      current += ch;
    } else if (ch === ")" || ch === "]" || ch === "}" || ch === ">") {
      depth = Math.max(0, depth - 1);
      current += ch;
    } else if (ch === "," && depth === 0) {
      if (current.trim() !== "") parts.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim() !== "") parts.push(current.trim());
  const filtered = parts.filter((part) => {
    if (part === "/" || part === "*") return false;
    if (isPython && /^(?:self|cls)(?:\s*[:=].*)?$/u.test(part)) return false;
    return true;
  });
  return filtered.length;
}

/**
 * Collect the complete parameter list text starting just after an opening `(` across line boundaries.
 * Returns `null` if no matching `)` is found within `maxSpanLines`.
 * @param {readonly string[]} lines
 * @param {number} startLineIndex
 * @param {number} afterOpenIndex
 * @param {boolean} isPython
 * @param {number} [maxSpanLines]
 * @returns {{ readonly paramText: string; readonly endLineIndex: number } | null}
 */
function collectBalancedParamList(
  lines,
  startLineIndex,
  afterOpenIndex,
  isPython,
  maxSpanLines = 40,
) {
  let depth = 1;
  let quote = "";
  let inBlockComment = false;
  let collected = "";
  const lastLine = Math.min(lines.length - 1, startLineIndex + maxSpanLines);

  for (let lineIdx = startLineIndex; lineIdx <= lastLine; lineIdx += 1) {
    const line = lines[lineIdx] ?? "";
    const startCol = lineIdx === startLineIndex ? afterOpenIndex : 0;
    if (lineIdx > startLineIndex) collected += "\n";
    for (let col = startCol; col < line.length; col += 1) {
      const ch = line[col] ?? "";
      const next = line[col + 1] ?? "";
      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          col += 1;
        }
        continue;
      }
      if (quote !== "") {
        collected += ch;
        if (ch === "\\" && col + 1 < line.length) {
          collected += next;
          col += 1;
        } else if (ch === quote) {
          quote = "";
        }
        continue;
      }
      if (isPython && ch === "#") break;
      if (!isPython && ch === "/" && next === "/") break;
      if (!isPython && ch === "/" && next === "*") {
        inBlockComment = true;
        col += 1;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === "`") {
        quote = ch;
        collected += ch;
      } else if (ch === "(") {
        depth += 1;
        collected += ch;
      } else if (ch === ")") {
        depth -= 1;
        if (depth === 0) {
          return { paramText: collected, endLineIndex: lineIdx };
        }
        collected += ch;
      } else {
        collected += ch;
      }
    }
  }
  return null;
}

/**
 * Scan JS/TS/Python/Go source files for single-line and multi-line function declarations exceeding `maxParams`.
 * @param {readonly { readonly path: string; readonly content: string }[]} files
 * @param {number} [maxParams]
 */
export function evaluateFunctionParams(files, maxParams = 5) {
  /** @type {{ readonly rule: "max-params"; readonly file: string; readonly line: number; readonly name: string; readonly actual: number; readonly limit: number; readonly message: string }[]} */
  const findings = [];
  for (const file of files) {
    const normalized = file.path.replaceAll("\\", "/");
    const isJsTs = /\.(?:[cm]?js|[cm]?ts)$/u.test(normalized);
    const isPy = /\.py$/u.test(normalized);
    const isGo = /\.go$/u.test(normalized);
    if (!isJsTs && !isPy && !isGo) continue;
    const lines = file.content.split(/\r?\n/u);
    const pattern = isPy
      ? /^\s*(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/u
      : isGo
        ? /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?\s*\(/u
        : /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*<[^>{}()]*>)?\s*\(/u;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      const match = pattern.exec(line);
      if (!match) continue;
      const fnName = match[1] ?? "anonymous";
      const collected = collectBalancedParamList(
        lines,
        i,
        match[0].length,
        isPy,
      );
      if (!collected) continue;
      const count = countParameters(collected.paramText, isPy);
      if (count > maxParams) {
        findings.push(
          Object.freeze({
            rule: "max-params",
            file: normalized,
            line: i + 1,
            name: fnName,
            actual: count,
            limit: maxParams,
            message: `function "${fnName}" declares ${String(count)} parameters (max ${String(maxParams)})`,
          }),
        );
      }
      i = collected.endLineIndex;
    }
  }
  return Object.freeze(findings);
}
