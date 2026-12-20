/**
 * Pure linear-time (`O(n)`) string trimming and delimited-block scanners.
 * Zero Node builtins, zero I/O.
 */

/** Remove all trailing occurrences of single-code-unit `char` in O(n) time. */
export function trimTrailingChar(text: string, char: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === char) {
    end -= 1;
  }
  return end === text.length ? text : text.slice(0, end);
}

/** Remove all leading and trailing occurrences of single-code-unit `char` in O(n) time. */
export function trimChar(text: string, char: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && text[start] === char) {
    start += 1;
  }
  while (end > start && text[end - 1] === char) {
    end -= 1;
  }
  return start === 0 && end === text.length ? text : text.slice(start, end);
}

/**
 * Strip or transform non-overlapping `open ... close` blocks in O(n) time.
 * Unclosed `open` markers are left untouched (matching non-greedy `open[\s\S]*?close`).
 */
export function replaceDelimitedBlocks(
  text: string,
  open: string,
  close: string,
  replacement: string | ((block: string) => string) = "",
): string {
  let cursor = 0;
  let out = "";
  while (cursor < text.length) {
    const start = text.indexOf(open, cursor);
    if (start < 0) {
      out += text.slice(cursor);
      break;
    }
    const closeIdx = text.indexOf(close, start + open.length);
    if (closeIdx < 0) {
      out += text.slice(cursor);
      break;
    }
    out += text.slice(cursor, start);
    const end = closeIdx + close.length;
    out +=
      typeof replacement === "function"
        ? replacement(text.slice(start, end))
        : replacement;
    cursor = end;
  }
  return out;
}

/** Extract all non-overlapping `open ... close` inner substrings in O(n) time. */
export function extractDelimitedBlocks(
  text: string,
  open: string,
  close: string,
): readonly string[] {
  const blocks: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf(open, cursor);
    if (start < 0) break;
    const innerStart = start + open.length;
    const closeIdx = text.indexOf(close, innerStart);
    if (closeIdx < 0) break;
    blocks.push(text.slice(innerStart, closeIdx));
    cursor = closeIdx + close.length;
  }
  return blocks;
}

/**
 * Extract the trimmed text of an ATX Markdown heading (`#`..`######` followed
 * by horizontal whitespace) in O(n) time.
 */
export function extractMarkdownHeading(
  line: string,
  minHashes: number,
  maxHashes: number,
): string | null {
  let hashes = 0;
  while (hashes < line.length && line[hashes] === "#") {
    hashes += 1;
  }
  if (hashes < minHashes || hashes > maxHashes) {
    return null;
  }
  const sep = line[hashes];
  if (sep !== " " && sep !== "\t") {
    return null;
  }
  const heading = line.slice(hashes + 1).trim();
  return heading.length > 0 ? heading : null;
}
