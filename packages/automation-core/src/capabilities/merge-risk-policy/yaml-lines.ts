export function normalizeYamlQuotes(line: string): string {
  return line.replace(/["']/gu, "");
}

function isUnescapedDoubleQuote(line: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && line[i] === "\\"; i -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 0;
}

function advanceQuotedIndex(line: string, index: number, quote: "'" | '"'): number | null {
  if (line[index] !== quote) return index;
  if (quote === "'" && line[index + 1] === "'") return index + 1;
  if (quote === '"' && !isUnescapedDoubleQuote(line, index)) return index;
  return null;
}

export function stripYamlInlineComment(line: string): string {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote !== null) {
      const next = advanceQuotedIndex(line, i, quote);
      if (next === null) quote = null;
      else i = next;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "#" && (i === 0 || /\s/u.test(line[i - 1] ?? ""))) return line.slice(0, i);
  }
  return line;
}

export function unwrapOuterYamlQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length < 2) return trimmed;
  const first = trimmed[0];
  if (first !== "'" && first !== '"') return trimmed;
  for (let i = 1; i < trimmed.length; i += 1) {
    const next = advanceQuotedIndex(trimmed, i, first);
    if (next === null) {
      if (i !== trimmed.length - 1) return trimmed;
      const inner = trimmed.slice(1, -1);
      return first === "'" ? inner.replace(/''/gu, "'") : inner.replace(/\\"/gu, '"');
    }
    i = next;
  }
  return trimmed;
}
