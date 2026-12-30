import { sanitizeInlineText } from "./sanitizer.ts";

const MARKUP_IN_WORD = String.raw`(?:[*_~\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]|<[^<>]*>)*`;
const spelled = (word: string): string => [...word].join(MARKUP_IN_WORD);
const CLOSING_KEYWORD = new RegExp(
  `(?<![a-z0-9])(?:${["closed", "closes", "close", "fixed", "fixes", "fix", "resolved", "resolves", "resolve"].map(spelled).join("|")})(?![a-z0-9]|[-/._=]+[a-z0-9])`,
  "giu",
);
const CLOSING_KEYWORD_IN_CODE =
  /(?<![a-z0-9])(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?=:?\s+(?:#\d|gh-\d|[\w.-]{1,100}\/[\w.-]{1,100}#\d|https?:\/\/\S{1,300}\/(?:issues|pull)\/\d))/giu;
const POSSIBLE_REFERENCE = /[#<[]|gh-|\/\/|www\.|\/(?:issues|pull)\//iu;
const CHARACTER_REFERENCE = /&(?=#|(?!lt;|gt;)[a-z][a-z0-9]{1,30};)/giu;
const CODE_SPAN = /(`[^`]+`)/u;
const UNCLEAR_CODE = /``|\\`|</u;
const opensInAddress = (beforeCode: string): boolean =>
  /\/\/|www\./iu.test(beforeCode.split(/[ \t\n\v\f\r]/u).at(-1) ?? "");
const isUnclearCode = (line: string): boolean =>
  UNCLEAR_CODE.test(line) ||
  line
    .split("`")
    .slice(0, -1)
    .some((part, index) => index % 2 === 0 && opensInAddress(part));

function splitWords(text: string, words: RegExp): string {
  return text.replaceAll(words, (word) => `${word[0]}\u{200B}${word.slice(1)}`);
}

// Invariant: the result is not sanitized again, which would put its closing words back together.
export function sanitizeProseLine(
  line: string,
  { keepsCode = false }: { readonly keepsCode?: boolean } = {},
): string {
  const clean = sanitizeInlineText(line);
  const mayNameIssue = POSSIBLE_REFERENCE.test(clean.replaceAll("\\", ""));
  const parts = keepsCode && !isUnclearCode(clean) ? clean.split(CODE_SPAN) : [clean];
  return parts
    .map((part, index) => {
      if (index % 2 === 1) return splitWords(part, CLOSING_KEYWORD_IN_CODE);
      const text = part.replaceAll(CHARACTER_REFERENCE, "&\u{200B}");
      return mayNameIssue ? splitWords(text, CLOSING_KEYWORD) : text;
    })
    .join("");
}
