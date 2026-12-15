/**
 * C# conditional tracking for `cant-fail-scanner.ts`.
 * Zero filesystem, process, or network imports.
 */

import type { ConditionalState } from "./cant-fail-profiles.ts";

const ELSE_RE = /^[\s}]*else\b/u;
const RETURN_RE = /\breturn\b/uy;

/** Comments, then raw, ordinary and character literals. */
const LITERALS_RE =
  /\/\/.*|\/\*.*?(?:\*\/|$)|"{3,}(?:.*?"{3,})?|"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?/gu;

/** Drop comments and literals, so their braces and semicolons don't count. */
export function maskCsharpLiterals(line: string): string {
  return line.replace(LITERALS_RE, " ");
}

/**
 * Follows an `if` or `else` to the end of its statement: the matching brace, on
 * whichever line it opens, or the semicolon when there are no braces. The line
 * that ends the statement still counts as inside it. `masked` must have its
 * string literals and comments masked.
 */
export function trackCsharpConditional(
  masked: string,
  startRe: RegExp,
  state: ConditionalState,
): ConditionalState {
  let { depth, pendingBody = false, parens = 0 } = state;
  let returns = false;
  const wasInside = depth > 0 || pendingBody;
  let started = false;
  let col = 0;
  if (!wasInside) {
    const start = startRe.exec(masked) ?? ELSE_RE.exec(masked);
    if (start === null) {
      return { insideConditional: false, depth: 0, startIndent: -1 };
    }
    started = true;
    pendingBody = true;
    col = start.index;
  }
  for (; col < masked.length; col += 1) {
    const ch = masked[col];
    if (pendingBody) {
      if (ch === "(") parens += 1;
      else if (ch === ")") parens -= 1;
      else if (parens > 0) continue;
      else if (ch === ";") pendingBody = false;
      else if (ch === "{") {
        pendingBody = false;
        depth = 1;
      } else {
        RETURN_RE.lastIndex = col;
        returns ||= RETURN_RE.test(masked);
      }
    } else if (depth > 0) {
      if (ch === "{") depth += 1;
      else if (ch === "}") depth -= 1;
    } else {
      const rest = ELSE_RE.exec(masked.slice(col));
      if (rest === null) break;
      pendingBody = true;
      col += rest.index;
    }
  }
  return {
    insideConditional: wasInside || started,
    depth,
    startIndent: -1,
    pendingBody,
    parens,
    returns,
  };
}
