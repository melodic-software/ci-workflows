/**
 * Pure-TS AST-free balanced parameter-list scanner for JS/TS, Python, and Go.
 * Zero filesystem, process, or network imports.
 */

export interface FileContentInput {
  readonly path: string;
  readonly content: string;
  readonly bytes?: Uint8Array;
}

export interface FunctionParamsFinding {
  readonly rule: "max-params";
  readonly file: string;
  readonly line: number;
  readonly name: string;
  readonly actual: number;
  readonly limit: number;
  readonly message: string;
}

const OPEN_NEST = new Set(["(", "[", "{"]);
const CLOSE_NEST = new Set([")", "]", "}"]);

function stepQuotedText(
  text: string,
  openIndex: number,
  quote: string,
): { readonly chunk: string; readonly endIndex: number } {
  let chunk = quote;
  for (let i = openIndex + 1; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    chunk += ch;
    if (ch === "\\" && i + 1 < text.length) {
      chunk += text[++i] ?? "";
    } else if (ch === quote) {
      return { chunk, endIndex: i };
    }
  }
  return { chunk, endIndex: text.length - 1 };
}

interface ParamSplitState {
  nestDepth: number;
  angleDepth: number;
  inDefaultValue: boolean;
  current: string;
}

function isDefaultValueAssign(trimmed: string, index: number): boolean {
  if (trimmed[index] !== "=") return false;
  const next = trimmed[index + 1] ?? "";
  if (next === "=" || next === ">") return false;
  const prev = trimmed[index - 1] ?? "";
  return !"=!<>&|+-*/%^".includes(prev);
}

function isDefaultValueGenericOpen(
  trimmed: string,
  openIndex: number,
): boolean {
  const prev = trimmed[openIndex - 1] ?? "";
  if (!/[A-Za-z0-9_$]/u.test(prev)) return false;
  let angle = 1;
  let nest = 0;
  for (let i = openIndex + 1; i < trimmed.length; i += 1) {
    const ch = trimmed[i] ?? "";
    if (ch === "'" || ch === '"' || ch === "`") {
      i = stepQuotedText(trimmed, i, ch).endIndex;
      continue;
    }
    if (ch === "=" && trimmed[i + 1] === ">") {
      i += 1;
      continue;
    }
    if (ch === "=" || ch === ";") return false;
    if (OPEN_NEST.has(ch)) nest += 1;
    else if (CLOSE_NEST.has(ch)) {
      if (nest === 0) return false;
      nest -= 1;
    } else if (nest === 0 && ch === "<") angle += 1;
    else if (nest === 0 && ch === ">") {
      angle -= 1;
      if (angle === 0) {
        return trimmed
          .slice(i + 1)
          .trimStart()
          .startsWith("(");
      }
    }
  }
  return false;
}

function stepParamTokenChar(
  trimmed: string,
  index: number,
  state: ParamSplitState,
  parts: string[],
): number {
  const ch = trimmed[index] ?? "";
  if (ch === "'" || ch === '"' || ch === "`") {
    const lit = stepQuotedText(trimmed, index, ch);
    state.current += lit.chunk;
    return lit.endIndex;
  }
  if (ch === "=" && trimmed[index + 1] === ">") {
    state.current += "=>";
    return index + 1;
  }
  if (OPEN_NEST.has(ch)) state.nestDepth += 1;
  else if (CLOSE_NEST.has(ch))
    state.nestDepth = Math.max(0, state.nestDepth - 1);
  else if (state.nestDepth === 0) {
    if (state.angleDepth === 0 && isDefaultValueAssign(trimmed, index)) {
      state.inDefaultValue = true;
    } else if (
      ch === "<" &&
      (!state.inDefaultValue || isDefaultValueGenericOpen(trimmed, index))
    ) {
      state.angleDepth += 1;
    } else if (ch === ">" && state.angleDepth > 0) {
      state.angleDepth -= 1;
    } else if (ch === "," && state.angleDepth === 0) {
      if (state.current.trim() !== "") parts.push(state.current.trim());
      state.current = "";
      state.inDefaultValue = false;
      return index;
    }
  }
  state.current += ch;
  return index;
}

function splitTopLevelParams(trimmed: string): string[] {
  const parts: string[] = [];
  const state: ParamSplitState = {
    nestDepth: 0,
    angleDepth: 0,
    inDefaultValue: false,
    current: "",
  };
  for (let i = 0; i < trimmed.length; i += 1) {
    i = stepParamTokenChar(trimmed, i, state, parts);
  }
  if (state.current.trim() !== "") parts.push(state.current.trim());
  return parts;
}

function countParameters(paramText: string, isPython: boolean): number {
  const trimmed = paramText.trim();
  if (trimmed === "") return 0;
  return splitTopLevelParams(trimmed).filter(
    (p) =>
      p !== "/" &&
      p !== "*" &&
      !(isPython && /^(?:self|cls)(?:\s*[:=].*)?$/u.test(p)),
  ).length;
}

interface ParamScanState {
  depth: number;
  quote: string;
  inBlockComment: boolean;
  collected: string;
}

function advanceParamIgnoredSpan(
  line: string,
  col: number,
  state: ParamScanState,
): number | null {
  const ch = line[col] ?? "";
  const next = line[col + 1] ?? "";
  if (state.inBlockComment) {
    if (ch === "*" && next === "/") {
      state.inBlockComment = false;
      return col + 1;
    }
    return col;
  }
  if (state.quote !== "") {
    state.collected += ch;
    if (ch === "\\" && col + 1 < line.length)
      state.collected += line[++col] ?? "";
    else if (ch === state.quote) state.quote = "";
    return col;
  }
  return null;
}

function stepUnquotedParamChar(
  ch: string,
  next: string,
  isPython: boolean,
  state: ParamScanState,
): "done" | "line-end" | "block-comment" | "continue" {
  if ((isPython && ch === "#") || (!isPython && ch === "/" && next === "/")) {
    return "line-end";
  }
  if (!isPython && ch === "/" && next === "*") {
    state.inBlockComment = true;
    return "block-comment";
  }
  if (ch === "'" || ch === '"' || ch === "`") {
    state.quote = ch;
  } else if (ch === "(") {
    state.depth += 1;
  } else if (ch === ")") {
    state.depth -= 1;
    if (state.depth === 0) return "done";
  }
  state.collected += ch;
  return "continue";
}

function scanParamLine(
  line: string,
  startCol: number,
  isPython: boolean,
  state: ParamScanState,
): boolean {
  for (let col = startCol; col < line.length; col += 1) {
    const skipped = advanceParamIgnoredSpan(line, col, state);
    if (skipped !== null) {
      col = skipped;
      continue;
    }
    const status = stepUnquotedParamChar(
      line[col] ?? "",
      line[col + 1] ?? "",
      isPython,
      state,
    );
    if (status === "done") return true;
    if (status === "line-end") return false;
    if (status === "block-comment") col += 1;
  }
  return false;
}

function collectBalancedParamList(
  lines: readonly string[],
  startLineIndex: number,
  afterOpenIndex: number,
  isPython: boolean,
  maxSpanLines = 40,
): { readonly paramText: string; readonly endLineIndex: number } | null {
  const state: ParamScanState = {
    depth: 1,
    quote: "",
    inBlockComment: false,
    collected: "",
  };
  const lastLine = Math.min(lines.length - 1, startLineIndex + maxSpanLines);
  for (let lineIdx = startLineIndex; lineIdx <= lastLine; lineIdx += 1) {
    if (lineIdx > startLineIndex) state.collected += "\n";
    const startCol = lineIdx === startLineIndex ? afterOpenIndex : 0;
    if (scanParamLine(lines[lineIdx] ?? "", startCol, isPython, state)) {
      return { paramText: state.collected, endLineIndex: lineIdx };
    }
  }
  return null;
}

function selectFunctionPattern(normalizedPath: string): {
  readonly isPy: boolean;
  readonly pattern: RegExp;
} | null {
  if (/\.(?:[cm]?js|[cm]?ts)$/u.test(normalizedPath)) {
    return {
      isPy: false,
      pattern:
        /^[ \t]*(?:export[ \t]+)?(?:default[ \t]+)?(?:async[ \t]+)?function(?:[ \t]*\*[ \t]*|[ \t]+)([A-Za-z_$][A-Za-z0-9_$]*)(?:[ \t]*<[^>{}()]*>)?[ \t]*\(/u,
    };
  }
  if (/\.py$/u.test(normalizedPath)) {
    return {
      isPy: true,
      pattern:
        /^[ \t]*(?:async[ \t]+)?def[ \t]+([A-Za-z_][A-Za-z0-9_]*)[ \t]*\(/u,
    };
  }
  if (/\.go$/u.test(normalizedPath)) {
    return {
      isPy: false,
      pattern:
        /^[ \t]*func[ \t]+(?:\([^)]*\)[ \t]*)?([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?[ \t]*\(/u,
    };
  }
  return null;
}

function scanSingleFileFunctionParams(
  normalizedPath: string,
  content: string,
  maxParams: number,
  findings: FunctionParamsFinding[],
): void {
  const target = selectFunctionPattern(normalizedPath);
  if (!target) return;
  const lines = content.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i += 1) {
    const match = target.pattern.exec(lines[i] ?? "");
    if (!match) continue;
    const fnName = match[1] ?? "anonymous";
    const collected = collectBalancedParamList(
      lines,
      i,
      match[0].length,
      target.isPy,
    );
    if (!collected) continue;
    const count = countParameters(collected.paramText, target.isPy);
    if (count > maxParams) {
      findings.push(
        Object.freeze({
          rule: "max-params" as const,
          file: normalizedPath,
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

/**
 * Scan JS/TS/Python/Go source files for single-line and multi-line function declarations exceeding `maxParams`.
 */
export function evaluateFunctionParams(
  files: readonly FileContentInput[],
  maxParams = 5,
): readonly FunctionParamsFinding[] {
  const findings: FunctionParamsFinding[] = [];
  for (const file of files) {
    scanSingleFileFunctionParams(
      file.path.replaceAll("\\", "/"),
      file.content,
      maxParams,
      findings,
    );
  }
  return Object.freeze(findings);
}
