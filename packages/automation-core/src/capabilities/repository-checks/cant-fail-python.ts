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
  /** Column where a string carried into each line ends; 0 when there is none. */
  readonly textEnd: readonly number[];
}

/**
 * Reads the strings and brackets of a file once. When they don't balance, no
 * line counts as continued, so one open quote can't hide the rest of the file.
 */
export function readPythonLayout(lines: readonly string[]): PythonLayout {
  const unbalanced = { lines, continued: [], textEnd: [] };
  const continued: boolean[] = [];
  const textEnd: number[] = [];
  let depth = 0;
  let quote = "";
  for (const line of lines) {
    if (quote === "" && depth > 0 && DEFINITION_RE.test(line)) {
      return unbalanced;
    }
    let inCarriedText = quote !== "";
    let end = inCarriedText ? line.length : 0;
    let joinsNextLine = false;
    continued.push(inCarriedText || depth > 0);
    for (let col = 0; col < line.length; col += 1) {
      const ch = line[col] ?? "";
      if (ch === "\\") {
        joinsNextLine = col === line.length - 1;
        col += 1;
      } else if (quote !== "") {
        if (!line.startsWith(quote, col)) continue;
        col += quote.length - 1;
        quote = "";
        if (inCarriedText) end = col + 1;
        inCarriedText = false;
      } else if (ch === "#") break;
      else if (ch === "'" || ch === '"') {
        quote = line.startsWith(ch.repeat(3), col) ? ch.repeat(3) : ch;
        col += quote.length - 1;
      } else if (ch === "(" || ch === "[" || ch === "{") depth += 1;
      else if (ch === ")" || ch === "]" || ch === "}") depth -= 1;
    }
    if (quote.length === 1 && !joinsNextLine) return unbalanced;
    textEnd.push(end);
  }
  return quote === "" && depth === 0
    ? { lines, continued, textEnd }
    : unbalanced;
}

/**
 * The indented block under the `def` at `startIndex`. The signature runs to the
 * first line that isn't continued, and only such a line can end the block by its
 * indent. After the first dedented continued line, multi-line string text is
 * left out, so an `assert` in it can't pass for a real one. Earlier text is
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
    bodyLines.push(
      pastDedent && isCarried ? line.slice(layout.textEnd[row]) : line,
    );
  }
  return {
    lines: bodyLines,
    carried,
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
 * not with the number of nested blocks. `assertionRe` must not span lines.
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
      ? assertionRe.test(line.slice(layout.textEnd[row]))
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
