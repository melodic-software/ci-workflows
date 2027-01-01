import { findMarkdownRanges } from "./markdown-ranges.ts";
import { OBJECT_REPLACEMENT_CHARACTER, sanitizeInlineText } from "./sanitizer.ts";

const MARKUP = String.raw`*_~\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}`;
const MARKUP_IN_WORD = `(?:[${MARKUP}]|<[^<>]*>)*`;
const BEFORE_REFERENCE = String.raw`(?:[${MARKUP}\s:!>"'(\]\\\x60]|<[^<>]*>)*`;
const REFERENCE = String.raw`(?:\]\(|[#<[]|gh\\?-|(?:https?:)?//|www\\?\.|[\w.*~\\-]{1,100}/[\w./*~\\-]{0,200}?(?:#|/(?:issues|pull)/))`;
const spelled = (word: string): string => [...word].join(MARKUP_IN_WORD);
const CLOSING_KEYWORD = new RegExp(
  `(?<![a-z0-9])(?:${["closed", "closes", "close", "fixed", "fixes", "fix", "resolved", "resolves", "resolve"].map(spelled).join("|")})(?![a-z0-9]|[-/._=]+[a-z0-9])(?=${BEFORE_REFERENCE}${REFERENCE})`,
  "giu",
);
const CLOSING_KEYWORD_IN_CODE =
  /(?<![a-z0-9])(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?=:?\s+(?:#\d|gh-\d|[\w.-]{1,100}\/[\w.-]{1,100}#\d|https?:\/\/\S{1,300}\/(?:issues|pull)\/\d))/giu;
const CHARACTER_REFERENCE = /&(?=#|(?!lt;|gt;)[a-z][a-z0-9]{1,30};)/giu;
const CODE_SPAN = /(`[^`]+`)/u;
const LINE_BREAK = /\r\n?|\n/u;
const INDENT = /^[ \t]*/u;
const BLOCK_START = /^(?:(?<heading>#{1,6})(?:[ \t]+|$)|(?<item>[-*+]|\d{1,3}[.)])[ \t]+)?/u;
const BLOCK_RULE = /^(?:`{3,}[^`]*|~{3,}.*|=+|-[ \t]*|(?:[-*_][ \t]*){2,})$/u;
const TAG_OPEN = /<(?!https?:\/\/[^\s<>`]*>)(?=[a-z/!?])/giu;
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

function splitClosingWords(clean: string, keepsCode: boolean): string {
  const parts = keepsCode && !isUnclearCode(clean) ? clean.split(CODE_SPAN) : [clean];
  return parts
    .map((part, index) =>
      index % 2 === 1
        ? splitWords(part, CLOSING_KEYWORD_IN_CODE)
        : splitWords(part.replaceAll(CHARACTER_REFERENCE, "&\u{200B}"), CLOSING_KEYWORD),
    )
    .join("");
}

// Invariant: the result is not sanitized again, which would put its closing words back together.
export function sanitizeProseLine(
  line: string,
  { keepsCode = false }: { readonly keepsCode?: boolean } = {},
): string {
  return splitClosingWords(sanitizeInlineText(line), keepsCode);
}

function sanitizeBlockLine(line: string): string {
  const indent = INDENT.exec(line)?.[0] ?? "";
  const clean = sanitizeInlineText(line);
  const { heading, item } = BLOCK_START.exec(clean)?.groups ?? {};
  const text = clean.replace(BLOCK_START, "");
  if (text === "" || BLOCK_RULE.test(clean) || BLOCK_RULE.test(text)) return "";
  if (heading !== undefined) return `**${text}**`;
  return item === undefined ? text : `${indent}${item} ${text}`;
}

export function escapeTags(text: string): string {
  const spans = findMarkdownRanges(text.replaceAll(TAG_OPEN, OBJECT_REPLACEMENT_CHARACTER))
    .filter(({ kind }) => kind === "span")
    .map(({ start, end }) => ({ start, end, code: text.slice(start, end) }))
    .filter(({ code }) => !code.includes("\n"));
  let escaped = "";
  let copied = 0;
  for (const { start, end, code } of spans) {
    escaped += text.slice(copied, start).replaceAll(TAG_OPEN, "&lt;") + code;
    copied = end;
  }
  return escaped + text.slice(copied).replaceAll(TAG_OPEN, "&lt;");
}

export function sanitizeProseBlock(text: string): string {
  const block = text.split(LINE_BREAK).map(sanitizeBlockLine).join("\n");
  return escapeTags(splitClosingWords(block.replaceAll(/\n{3,}/gu, "\n\n").trim(), false));
}
