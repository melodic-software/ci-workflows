/**
 * JS/TS string-literal masking, regex skipping, and nested-function brace-depth
 * tracking for `cant-fail-scanner.ts`. Zero filesystem, process, or network imports.
 */

const REGEX_PRECEDER_RE =
  /(?:^|[([,=:!?&|;{}~+-]|\b(?:return|throw|case))\s*$/u;

const JS_FN_HEADER_RE =
  /(?:\bfunction\b[^{;]*|=>\s*|(?:^|[;{},\s])(?!(?:if|for|while|switch|catch|else|try|finally|return|throw|new)\b)(?:async\s+)?[A-Za-z_$][A-Za-z0-9_$]*\s*\([^)]*\)\s*(?::\s*[^{;]+)?)$/u;

/** A C# lambda may open its brace on the line after the arrow. */
const FN_KEYWORD_RES = Object.freeze({
  csharp: /\bdelegate\b|=>\s*$/u,
  go: /\bfunc\s*\(/u,
  "js-ts": /\bfunction\b/u,
});

export interface FnScopeState {
  readonly braceDepth: number;
  readonly fnDepths: readonly number[];
  readonly sawFnKeyword: boolean;
}

function hashText(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

function readQuotedLiteral(
  line: string,
  openIndex: number,
  quote: string,
): { readonly placeholder: string; readonly endIndex: number } {
  let buf = "";
  for (let col = openIndex + 1; col < line.length; col += 1) {
    const ch = line[col] ?? "";
    if (ch === "\\" && col + 1 < line.length) {
      buf += ch + (line[++col] ?? "");
    } else if (ch === quote) {
      return { placeholder: `__str_${hashText(buf)}__`, endIndex: col };
    } else {
      buf += ch;
    }
  }
  return { placeholder: "", endIndex: line.length - 1 };
}

/**
 * Mask quoted string literals and trailing `//` comments so string fixtures
 * never trigger false positives.
 */
export function maskJsLiterals(line: string): string {
  let out = "";
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] ?? "";
    const next = line[i + 1] ?? "";
    if (ch === "/" && next === "/") break;
    if (ch === "'" || ch === '"' || ch === "`") {
      const lit = readQuotedLiteral(line, i, ch);
      out += lit.placeholder;
      i = lit.endIndex;
    } else {
      out += ch;
    }
  }
  return out;
}

export function skipJsRegexLiteral(line: string, startCol: number): number {
  let inClass = false;
  for (let col = startCol + 1; col < line.length; col += 1) {
    const ch = line[col] ?? "";
    if (ch === "\\" && col + 1 < line.length) {
      col += 1;
      continue;
    }
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) return col;
  }
  return startCol;
}

export function isRegexStart(line: string, slashCol: number): boolean {
  return REGEX_PRECEDER_RE.test(line.slice(0, slashCol));
}

function popExitedFnScopes(fnDepths: number[], braceDepth: number): void {
  while (fnDepths.length > 0) {
    const topDepth = fnDepths[fnDepths.length - 1] ?? 0;
    if (braceDepth >= topDepth) break;
    fnDepths.pop();
  }
}

export function advanceFnScope(
  masked: string,
  isHeaderLine: boolean,
  state: FnScopeState,
  language: "csharp" | "go" | "js-ts",
): FnScopeState {
  let braceDepth = state.braceDepth;
  const fnDepths = [...state.fnDepths];
  const keyword = FN_KEYWORD_RES[language];
  let sawFnKeyword =
    state.sawFnKeyword || (!isHeaderLine && keyword.test(masked));
  for (let col = 0; col < masked.length; col += 1) {
    const ch = masked[col] ?? "";
    if (language === "js-ts" && ch === "/" && isRegexStart(masked, col)) {
      col = skipJsRegexLiteral(masked, col);
      continue;
    }
    if (ch === "{") {
      braceDepth += 1;
      const prefix = masked.slice(Math.max(0, col - 120), col);
      const header =
        (language === "js-ts" && JS_FN_HEADER_RE.test(prefix)) ||
        (language === "csharp" && /=>\s*$/u.test(prefix));
      if (!isHeaderLine && (sawFnKeyword || header)) {
        fnDepths.push(braceDepth);
      }
      sawFnKeyword = false;
    } else if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      popExitedFnScopes(fnDepths, braceDepth);
    } else if (ch === ";") {
      sawFnKeyword = false;
    }
  }
  return { braceDepth, fnDepths, sawFnKeyword };
}
