export const HTML_SPACE = "[ \\t\\v\\f\\r\\n]";
const HTML_ATTRIBUTE = `${HTML_SPACE}+[a-z_:][a-z0-9_.:-]*(?:${HTML_SPACE}*=${HTML_SPACE}*(?:[^ \\t\\v\\f\\r\\n"'=<>\`]+|'[^']*'|"[^"]*"))?`;
export const HTML_TAG = `<(?:[a-z][a-z0-9-]*(?:${HTML_ATTRIBUTE})*${HTML_SPACE}*/?|/[a-z][a-z0-9-]*${HTML_SPACE}*)>`;
const EMAIL_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const INLINE_MARKUP = [
  { pattern: new RegExp(`^${HTML_TAG}`, "i"), close: ">" },
  { pattern: /^<[a-z][a-z0-9.+-]{1,31}:[^\s<>]*>/i, close: ">" },
  {
    pattern: new RegExp(
      `^<[a-z0-9.!#$%&'*+/=?^_\`{|}~-]+@${EMAIL_LABEL}(?:\\.${EMAIL_LABEL})*>`,
      "i",
    ),
    close: ">",
  },
  { pattern: /^<\?.*?\?>/su, close: "?>" },
  { pattern: /^<![A-Z]+[ \t\v\f\r\n][^>]*>/u, close: ">" },
  { pattern: /^<!\[CDATA\[.*?\]\]>/isu, close: "]]>" },
];

export interface InlineMarkup {
  readonly pattern: RegExp;
  readonly lastClose: number;
}

export function findClosableMarkup(content: string): readonly InlineMarkup[] {
  return INLINE_MARKUP.map(({ pattern, close }) => ({
    pattern,
    lastClose: content.lastIndexOf(close),
  }));
}

export function matchMarkup(
  content: string,
  start: number,
  markup: readonly InlineMarkup[],
): number {
  const rest = content.slice(start);
  for (const { pattern, lastClose } of markup) {
    const found = lastClose > start ? pattern.exec(rest) : null;
    if (found !== null) return found[0].length;
  }
  return 0;
}
