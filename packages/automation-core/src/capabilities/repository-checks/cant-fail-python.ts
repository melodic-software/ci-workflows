/**
 * Python line layout and block reader for `cant-fail-scanner.ts`.
 * Zero filesystem, process, or network imports.
 */

/** Python keywords, so never the start of a line inside an open bracket. */
const DEFINITION_RE = /^\s*(?:async\s+def|def|class)\s/u;

export interface PythonLayout {
  readonly lines: readonly string[];
  /** Whether each line starts inside a string or an open bracket. */
  readonly continued: readonly boolean[];
  /** Each continued line with its strings and comment blanked; "" otherwise. */
  readonly code: readonly string[];
  /** Each line's comment, from its `#`; "" when it has none. */
  readonly comment: readonly string[];
}

/**
 * A replacement field of an f-string: code until its closing brace, or until a
 * `:` at its own depth starts the format spec, which is text again.
 */
interface Field {
  readonly quote: string;
  readonly depth: number;
  spec: boolean;
}

/** Whether the quote at `col` opens an f-string or t-string. */
function isFormatted(line: string, col: number): boolean {
  const prefix = /(?:^|\W)([A-Za-z]{1,2})$/u.exec(
    line.slice(Math.max(0, col - 3), col),
  );
  return /^(?:f|t|rf|fr|rt|tr)$/iu.test(prefix?.[1] ?? "");
}

/**
 * Reads the strings and brackets of a file once. When they don't balance, no
 * line counts as continued, so one open quote can't hide the rest of the file.
 * The replacement fields of f-strings are read as code, so a Python 3.12
 * f-string that reuses its own quotes inside a field reads as one string.
 */
export function readPythonLayout(lines: readonly string[]): PythonLayout {
  const unbalanced = { lines, continued: [], code: [], comment: [] };
  const continued: boolean[] = [];
  const code: string[] = [];
  const comment: string[] = [];
  const fields: Field[] = [];
  let depth = 0;
  let quote = "";
  let formatted = false;
  for (const line of lines) {
    const isContinued = quote !== "" || depth > 0 || fields.length > 0;
    if (isContinued && quote === "" && DEFINITION_RE.test(line)) {
      return unbalanced;
    }
    let joinsNextLine = false;
    let codeEnd = line.length;
    const text: number[] = [];
    let textFrom = quote === "" ? -1 : 0;
    continued.push(isContinued);
    for (let col = 0; col < line.length; col += 1) {
      const ch = line[col] ?? "";
      const next = line[col + 1];
      const beforeBrace = formatted && (next === "{" || next === "}");
      if (ch === "\\" && !(quote !== "" && beforeBrace)) {
        joinsNextLine = col === line.length - 1;
        col += 1;
      } else if (quote !== "") {
        if (formatted && ch === "{") {
          if (line[col + 1] === "{" && !fields.at(-1)?.spec) col += 1;
          else {
            fields.push({ quote, depth, spec: false });
            quote = "";
            text.push(textFrom, col + 1);
          }
          continue;
        }
        if (ch === "}" && fields.at(-1)?.spec) {
          fields.pop();
          continue;
        }
        if (!line.startsWith(quote, col)) continue;
        col += quote.length - 1;
        quote = "";
        text.push(textFrom, col + 1);
      } else if (ch === "#") {
        codeEnd = col;
        break;
      } else if (ch === "'" || ch === '"') {
        quote = line.startsWith(ch.repeat(3), col) ? ch.repeat(3) : ch;
        formatted = isFormatted(line, col);
        textFrom = col;
        col += quote.length - 1;
      } else if (ch === ":" && fields.at(-1)?.depth === depth) {
        const field = fields.at(-1);
        if (field) field.spec = true;
        quote = field?.quote ?? "";
        formatted = true;
        textFrom = col;
      } else if (ch === "}" && fields.at(-1)?.depth === depth) {
        quote = fields.pop()?.quote ?? "";
        formatted = true;
        textFrom = col;
      } else if (ch === "(" || ch === "[" || ch === "{") depth += 1;
      else if (ch === ")" || ch === "]" || ch === "}") depth -= 1;
    }
    if (quote !== "") text.push(textFrom, line.length);
    if (quote.length === 1 && !joinsNextLine) return unbalanced;
    code.push(isContinued ? blank(line, text, codeEnd) : "");
    comment.push(line.slice(codeEnd));
  }
  return quote === "" && depth === 0 && fields.length === 0
    ? { lines, continued, code, comment }
    : unbalanced;
}

/**
 * `line` up to `end`, with each `[from, to)` column range in `text` as spaces.
 */
function blank(line: string, text: readonly number[], end: number): string {
  if (text.length === 0) return line.slice(0, end);
  let out = "";
  let at = 0;
  for (let k = 0; k < text.length && at < end; k += 2) {
    const from = Math.min(text[k] ?? 0, end);
    const to = Math.min(text[k + 1] ?? 0, end);
    out += line.slice(at, from) + " ".repeat(Math.max(0, to - from));
    at = Math.max(at, to);
  }
  return out + line.slice(at, end);
}

/**
 * The indented block under the `def` at `startIndex`. The signature runs to the
 * first line that isn't continued, and only such a line can end the block by its
 * indent. After the first dedented continued line, only code outside strings
 * and comments is kept, so an `assert` in text can't pass for a real one. Earlier text is
 * kept, because tests already pass on it. A `def` that is itself string text is
 * read by indent alone.
 */
export function extractIndentedBlock(
  layout: PythonLayout,
  startIndex: number,
  defIndent: number,
): {
  readonly lines: readonly string[];
  /** Lines that continue a statement, so their indent means nothing. */
  readonly carried: readonly boolean[];
  /** Comments of the lines `lines` holds only as code, past a dedent. */
  readonly comments: readonly string[];
  readonly bodyIndex: number;
  readonly endIndex: number;
} {
  const embedded = layout.continued[startIndex] ?? false;
  const isContinued = (row: number): boolean =>
    !embedded && (layout.continued[row] ?? false);
  let bodyIndex = startIndex + 1;
  while (isContinued(bodyIndex)) bodyIndex += 1;
  const bodyLines: string[] = [];
  const carried: boolean[] = [];
  const comments: string[] = [];
  let pastDedent = false;
  for (let row = bodyIndex; row < layout.lines.length; row += 1) {
    const line = layout.lines[row] ?? "";
    const trimmed = line.trim();
    const isCarried = isContinued(row);
    if (trimmed !== "" && !trimmed.startsWith("#")) {
      const indent = line.length - line.trimStart().length;
      if (indent <= defIndent) {
        if (!isCarried) break;
        pastDedent = true;
      }
    }
    carried.push(isCarried);
    const asCode = pastDedent && isCarried;
    bodyLines.push(asCode ? (layout.code[row] ?? "") : line);
    if (asCode) comments.push(layout.comment[row] ?? "");
  }
  return {
    lines: bodyLines,
    carried,
    comments,
    bodyIndex,
    endIndex: bodyIndex + bodyLines.length - 1,
  };
}

/** Finds, for any start row, the first row at or after it whose value is at most a limit. */
function firstAtMost(
  values: readonly number[],
): (from: number, limit: number) => number {
  let size = 1;
  while (size < values.length) size *= 2;
  const tree = new Float64Array(2 * size).fill(Number.POSITIVE_INFINITY);
  values.forEach((value, row) => {
    tree[size + row] = value;
  });
  for (let node = size - 1; node > 0; node -= 1) {
    tree[node] = Math.min(tree[2 * node] ?? 0, tree[2 * node + 1] ?? 0);
  }
  const find = (
    node: number,
    lo: number,
    hi: number,
    from: number,
    limit: number,
  ): number => {
    if (hi <= from || (tree[node] ?? 0) > limit) return values.length;
    if (hi - lo === 1) return lo;
    const mid = (lo + hi) / 2;
    const left = find(2 * node, lo, mid, from, limit);
    return left < values.length
      ? left
      : find(2 * node + 1, mid, hi, from, limit);
  };
  return (from, limit) => find(1, 0, size, from, limit);
}

/**
 * Whether the block under each `def` mentions `assertionRe`, read the way
 * {@link extractIndentedBlock} reads it, in time that grows with the file and
 * not with the number of nested blocks. Testing line by line matches testing
 * the joined block only when `assertionRe` has no `g` or `y` flag (it is tested
 * twice per line), no `^` or `$` without the `m` flag, and no match that spans
 * lines.
 */
export function blockAssertionReader(
  layout: PythonLayout,
  assertionRe: RegExp,
): (startIndex: number, defIndent: number) => boolean {
  const rows = layout.lines.length;
  const continued: boolean[] = [];
  const indents: number[] = [];
  const statementIndents: number[] = [];
  const written = new Int32Array(rows + 1);
  const pastDedent = new Int32Array(rows + 1);
  for (let row = 0; row < rows; row += 1) {
    const line = layout.lines[row] ?? "";
    const trimmed = line.trim();
    const isContinued = layout.continued[row] ?? false;
    const indent =
      trimmed !== "" && !trimmed.startsWith("#")
        ? line.length - line.trimStart().length
        : Number.POSITIVE_INFINITY;
    const asWritten = assertionRe.test(line);
    const afterText = isContinued
      ? assertionRe.test(layout.code[row] ?? "")
      : asWritten;
    continued.push(isContinued);
    indents.push(indent);
    statementIndents.push(isContinued ? Number.POSITIVE_INFINITY : indent);
    written[row + 1] = (written[row] ?? 0) + (asWritten ? 1 : 0);
    pastDedent[row + 1] = (pastDedent[row] ?? 0) + (afterText ? 1 : 0);
  }
  const anyRow = firstAtMost(indents);
  const statementRow = firstAtMost(statementIndents);
  const anyIn = (counts: Int32Array, from: number, to: number): boolean =>
    to > from && (counts[to] ?? 0) > (counts[from] ?? 0);
  return (startIndex, defIndent) => {
    if (continued[startIndex]) {
      return anyIn(written, startIndex + 1, anyRow(startIndex + 1, defIndent));
    }
    let bodyIndex = startIndex + 1;
    while (continued[bodyIndex]) bodyIndex += 1;
    const end = statementRow(bodyIndex, defIndent);
    const dedent = Math.min(anyRow(bodyIndex, defIndent), end);
    return anyIn(written, bodyIndex, dedent) || anyIn(pastDedent, dedent, end);
  };
}
