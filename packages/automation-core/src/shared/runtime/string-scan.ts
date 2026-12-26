export function trimTrailingChar(text: string, char: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === char) {
    end -= 1;
  }
  return end === text.length ? text : text.slice(0, end);
}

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
    out += typeof replacement === "function" ? replacement(text.slice(start, end)) : replacement;
    cursor = end;
  }
  return out;
}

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

function isHorizontalSpace(char: string | undefined): boolean {
  return char === " " || char === "\t";
}

function stripClosingHeadingHashes(text: string): string {
  let end = text.length;
  while (end > 0 && isHorizontalSpace(text[end - 1])) {
    end -= 1;
  }
  let hashStart = end;
  while (hashStart > 0 && text[hashStart - 1] === "#") {
    hashStart -= 1;
  }
  if (hashStart < end && (hashStart === 0 || isHorizontalSpace(text[hashStart - 1]))) {
    end = hashStart;
    while (end > 0 && isHorizontalSpace(text[end - 1])) {
      end -= 1;
    }
  }
  return end === text.length ? text : text.slice(0, end);
}

export function parseMarkdownHeading(
  line: string,
  minHashes: number,
  maxHashes: number,
): { readonly level: number; readonly text: string } | null {
  let hashes = 0;
  while (hashes < line.length && line[hashes] === "#") {
    hashes += 1;
  }
  if (hashes < minHashes || hashes > maxHashes) {
    return null;
  }
  if (!isHorizontalSpace(line[hashes])) {
    return null;
  }
  const heading = stripClosingHeadingHashes(line.slice(hashes + 1).trim());
  return heading.length > 0 ? { level: hashes, text: heading } : null;
}

export function extractMarkdownHeading(
  line: string,
  minHashes: number,
  maxHashes: number,
): string | null {
  return parseMarkdownHeading(line, minHashes, maxHashes)?.text ?? null;
}
