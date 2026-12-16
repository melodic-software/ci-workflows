/**
 * Python line layout and block reader for `cant-fail-scanner.ts`.
 * Zero filesystem, process, or network imports.
 */

/** Keeps a huge indent from being repeated on every line that follows it. */
const MAX_INDENT = 200;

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
 * left out, so an `assert` in it can't pass for a real one, and continued lines
 * are indented, so they can't end an `if`. Earlier text is kept, because tests
 * already pass on it. A `def` that is itself string text is read by indent alone.
 */
export function extractIndentedBlock(
  layout: PythonLayout,
  startIndex: number,
  defIndent: number,
): {
  readonly lines: readonly string[];
  readonly bodyIndex: number;
  readonly endIndex: number;
} {
  const embedded = layout.continued[startIndex] ?? false;
  const isContinued = (row: number): boolean =>
    !embedded && (layout.continued[row] ?? false);
  let bodyIndex = startIndex + 1;
  while (isContinued(bodyIndex)) bodyIndex += 1;
  const bodyLines: string[] = [];
  let pastDedent = false;
  let statementIndent = 0;
  for (let row = bodyIndex; row < layout.lines.length; row += 1) {
    const line = layout.lines[row] ?? "";
    const trimmed = line.trim();
    const carried = isContinued(row);
    if (trimmed !== "" && !trimmed.startsWith("#")) {
      const indent = line.length - line.trimStart().length;
      if (indent <= defIndent) {
        if (!carried) break;
        pastDedent = true;
      }
      if (!carried) statementIndent = Math.min(indent, MAX_INDENT);
    }
    bodyLines.push(
      pastDedent && carried
        ? " ".repeat(statementIndent + 1) + line.slice(layout.textEnd[row])
        : line,
    );
  }
  return {
    lines: bodyLines,
    bodyIndex,
    endIndex: Math.max(startIndex, bodyIndex + bodyLines.length - 1),
  };
}
