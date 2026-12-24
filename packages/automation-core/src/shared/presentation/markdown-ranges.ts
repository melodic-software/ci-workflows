const COMMENT_OPEN = "<!--";
const COMMENT_CLOSE = "-->";
const SHORTEST_COMMENT = "<!-->";
const INLINE_TOKEN = /\\[\\`<]|(?<ticks>`+)(?<span>.*?(?<!`)\k<ticks>(?!`))?|<!--|</su;
const RAW_HTML_TOKEN = /<!--/u;

const LINE_END = /\r\n?|\n/u;
const FENCE_OPEN = /^ {0,3}(?<fence>`{3,}(?![^`]*`)|~{3,})/u;
const THEMATIC_BREAK = /^ {0,3}(?<mark>[-*_])[ \t]*(?:\k<mark>[ \t]*){2,}[\r\n]*$/u;
const HEADING = /^ {0,3}#{1,6}(?:[ \t\r\n]|$)/u;
const BLANK_LINE = /^[ \t]*[\r\n]*$/u;
const HTML_BLOCK_TAG =
  "address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|section|source|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul";
const HTML_SPACE = "[ \\t\\v\\f\\r\\n]";
const HTML_ATTRIBUTE = `${HTML_SPACE}+[a-z_:][a-z0-9_.:-]*(?:${HTML_SPACE}*=${HTML_SPACE}*(?:[^ \\t\\v\\f\\r\\n"'=<>\`]+|'[^']*'|"[^"]*"))?`;
const HTML_TAG_START = `[a-z][a-z0-9-]*(?:${HTML_ATTRIBUTE})*`;
const HTML_TAG = `<(?:${HTML_TAG_START}${HTML_SPACE}*/?|/[a-z][a-z0-9-]*${HTML_SPACE}*)>`;
const LONE_TAG: LeafBlock = {
  open: new RegExp(`^ {0,3}${HTML_TAG}[ \\t\\f\\r\\n]*$`, "i"),
  close: BLANK_LINE,
};
const INLINE_MARKUP = [
  new RegExp(`^${HTML_TAG}`, "i"),
  /^<[a-z][a-z0-9.+-]{1,31}:[^\s<>]*>/iu,
  /^<[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+>/iu,
  /^<\?.*?\?>/su,
  /^<![A-Z]+[ \t\v\f\r\n][^>]*>/u,
  /^<!\[CDATA\[.*?\]\]>/isu,
];
const OPEN_INLINE_MARKUP = [
  new RegExp(
    `^<(?:${HTML_TAG_START}(?:${HTML_SPACE}+[a-z_:][a-z0-9_.:-]*${HTML_SPACE}*=${HTML_SPACE}*(?:'[^']*|"[^"]*)?|${HTML_SPACE}*/?)|/[a-z][a-z0-9-]*${HTML_SPACE}*)$`,
    "i",
  ),
  /^<\?/u,
  /^<![A-Z]+(?:[ \t\v\f\r\n]|$)/u,
  /^<!\[CDATA\[/iu,
];
// https://github.com/github/cmark-gfm/blob/master/src/scanners.re
const HTML_BLOCKS: readonly LeafBlock[] = [
  {
    open: /^ {0,3}<(?:pre|script|style|textarea)(?:[ \t\v\f\r\n>]|$)/i,
    close: /<\/(?:pre|script|style|textarea)>/i,
  },
  { open: /^ {0,3}<!--/u, close: /-->/u },
  { open: /^ {0,3}<\?/u, close: /\?>/u },
  { open: /^ {0,3}<![A-Z]/u, close: />/u },
  { open: /^ {0,3}<!\[CDATA\[/u, close: /\]\]>/u },
  {
    open: new RegExp(`^ {0,3}</?(?:${HTML_BLOCK_TAG})(?:${HTML_SPACE}|/?>|$)`, "i"),
    close: BLANK_LINE,
  },
];
const NOT_PARAGRAPH = [FENCE_OPEN, THEMATIC_BREAK, HEADING, ...HTML_BLOCKS.map(({ open }) => open)];
const INDENTED_CODE = /^ {4}/u;
const TAB_STOP = 4;
const CONTAINER_PREFIX = /^[ \t>*+\-\d.)]*/u;
const QUOTE_MARKER = /^ {0,3}> ?/u;
const EMPTY_ITEM_MARKER = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?=[ \t]*[\r\n]*$)/u;
const ITEM_MARKER = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?: {1,4}(?! )| )/u;
const PARAGRAPH_ENDING_ITEM_MARKER = /^ {0,3}(?:[-*+]|1[.)])[ \t]+[^ \t\r\n]/u;
const MAX_CONTAINER_DEPTH = 32;

interface LeafBlock {
  readonly open: RegExp;
  readonly close: RegExp;
}

interface MarkdownLine {
  readonly containers: readonly RegExp[];
  readonly rest: string;
}

interface MarkdownPosition {
  readonly containers: readonly RegExp[];
  readonly inParagraph: boolean;
  readonly inEmptyItem: boolean;
}

interface InlineScan {
  readonly from: number;
  readonly end: number;
  readonly isHtml: boolean;
  readonly hasOpenInline: boolean;
}

interface InlineToken {
  readonly range?: MarkdownRange | undefined;
  readonly length: number;
  readonly opensInline: boolean;
}

export interface MarkdownRange {
  readonly kind: "comment" | "fence" | "fenceInHtml" | "span";
  readonly start: number;
  readonly end: number;
}

function isBlank(line: string): boolean {
  return BLANK_LINE.test(line);
}

function expandPrefixTabs(line: string): string {
  const [prefix = ""] = CONTAINER_PREFIX.exec(line) ?? [];
  if (!prefix.includes("\t")) return line;
  let expanded = "";
  for (const character of prefix) {
    expanded +=
      character === "\t" ? " ".repeat(TAB_STOP - (expanded.length % TAB_STOP)) : character;
  }
  return expanded + line.slice(prefix.length);
}

function insideItem(indent: number): RegExp {
  return new RegExp(`^(?:[ \\t]*[\\r\\n]*$| {${indent}})`, "u");
}

function continueContainers(containers: readonly RegExp[], line: string): MarkdownLine {
  let rest = line;
  for (const [depth, container] of containers.entries()) {
    if (isBlank(rest)) {
      const quote = containers.indexOf(QUOTE_MARKER, depth);
      return { containers: quote < 0 ? containers : containers.slice(0, quote), rest };
    }
    const lead = container.exec(rest);
    if (lead === null) return { containers: containers.slice(0, depth), rest };
    rest = rest.slice(lead[0].length);
  }
  return { containers, rest };
}

function openContainer(rest: string): { container: RegExp; width: number } | undefined {
  const quote = QUOTE_MARKER.exec(rest);
  if (quote) return { container: QUOTE_MARKER, width: quote[0].length };
  if (THEMATIC_BREAK.test(rest)) return undefined;
  const empty = EMPTY_ITEM_MARKER.exec(rest);
  if (empty) return { container: insideItem(empty[0].length + 1), width: empty[0].length };
  const item = ITEM_MARKER.exec(rest);
  return item ? { container: insideItem(item[0].length), width: item[0].length } : undefined;
}

function openContainers(line: MarkdownLine, inParagraph: boolean): MarkdownLine {
  const containers = [...line.containers];
  let { rest } = line;
  if (inParagraph && !QUOTE_MARKER.test(rest) && !PARAGRAPH_ENDING_ITEM_MARKER.test(rest)) {
    return line;
  }
  while (containers.length < MAX_CONTAINER_DEPTH) {
    const opened = openContainer(rest);
    if (opened === undefined) break;
    containers.push(opened.container);
    rest = rest.slice(opened.width);
  }
  return { containers, rest };
}

function readLine(
  previous: MarkdownPosition,
  line: string,
): { position: MarkdownPosition; rest: string } {
  const continued = continueContainers(previous.containers, line);
  const staysInside = continued.containers.length === previous.containers.length;
  const opened = openContainers(continued, previous.inParagraph && staysInside);
  const { rest } = opened;
  const opensContainer = opened.containers.length > continued.containers.length;
  const endsParagraph = isBlank(rest) || NOT_PARAGRAPH.some((block) => block.test(rest));
  const continuesParagraph = previous.inParagraph && !opensContainer && !endsParagraph;
  if (continuesParagraph) return { position: previous, rest };
  const endsEmptyItem = previous.inEmptyItem && staysInside && isBlank(rest);
  return {
    position: {
      containers: endsEmptyItem ? opened.containers.slice(0, -1) : opened.containers,
      inParagraph: !endsParagraph && !INDENTED_CODE.test(rest) && !LONE_TAG.open.test(rest),
      inEmptyItem: opensContainer && isBlank(rest) && opened.containers.at(-1) !== QUOTE_MARKER,
    },
    rest,
  };
}

function findLineEnd(text: string, from: number): number {
  const found = LINE_END.exec(text.slice(from));
  return found === null ? text.length : from + found.index + found[0].length;
}

function findFenceClose({ containers }: MarkdownPosition, rest: string): RegExp | undefined {
  if (containers.length >= MAX_CONTAINER_DEPTH) return undefined;
  const fence = FENCE_OPEN.exec(rest)?.groups?.fence;
  return fence === undefined
    ? undefined
    : new RegExp(`^ {0,3}${fence}${fence.charAt(0)}*[ \\t]*[\\r\\n]*$`, "u");
}

function findHtmlClose({ inParagraph }: MarkdownPosition, rest: string): RegExp | undefined {
  const blocks = inParagraph ? HTML_BLOCKS : [...HTML_BLOCKS, LONE_TAG];
  return blocks.find(({ open }) => open.test(rest))?.close;
}

function findBlockEnd(
  text: string,
  from: number,
  close: RegExp,
  containers: readonly RegExp[],
): number {
  let start = from;
  while (start < text.length) {
    const end = findLineEnd(text, start);
    const line = continueContainers(containers, expandPrefixTabs(text.slice(start, end)));
    if (line.containers.length < containers.length) return start;
    if (close.test(line.rest)) return end;
    start = end;
  }
  return start;
}

function readInlineMarkup(rest: string): InlineToken {
  for (const markup of INLINE_MARKUP) {
    const found = markup.exec(rest);
    if (found !== null) return { length: found[0].length, opensInline: false };
  }
  return { length: 1, opensInline: OPEN_INLINE_MARKUP.some((open) => open.test(rest)) };
}

function readInlineRange(
  text: string,
  start: number,
  token: RegExpExecArray,
  lastCommentClose: number,
): MarkdownRange | undefined {
  if (token.groups?.span !== undefined) {
    return { kind: "span", start, end: start + token[0].length };
  }
  const earliestClose = start + SHORTEST_COMMENT.length - COMMENT_CLOSE.length;
  if (token[0] !== COMMENT_OPEN || earliestClose > lastCommentClose) return undefined;
  const end = text.indexOf(COMMENT_CLOSE, earliestClose) + COMMENT_CLOSE.length;
  return { kind: "comment", start, end };
}

function readInlineToken(
  text: string,
  token: RegExpExecArray,
  { from, end, hasOpenInline }: InlineScan,
  lastCommentClose: number,
): InlineToken {
  const start = from + token.index;
  if (token[0] === "<") {
    return hasOpenInline
      ? { length: 1, opensInline: false }
      : readInlineMarkup(text.slice(start, end));
  }
  const found = readInlineRange(text, start, token, lastCommentClose);
  const ticks = token.groups?.ticks;
  const range = hasOpenInline && ticks !== undefined ? undefined : found;
  return {
    range,
    length: range === undefined ? (ticks ?? token[0]).length : range.end - start,
    opensInline: ticks !== undefined && found === undefined,
  };
}

function findInlineRanges(
  text: string,
  paragraph: InlineScan,
  lastCommentClose: number,
): { ranges: readonly MarkdownRange[]; end: number; hasOpenInline: boolean } {
  const ranges: MarkdownRange[] = [];
  const tokens = paragraph.isHtml ? RAW_HTML_TOKEN : INLINE_TOKEN;
  let scan = paragraph;
  while (true) {
    const { from, end, hasOpenInline } = scan;
    const token = tokens.exec(text.slice(from, end));
    if (token === null) return { ranges, end, hasOpenInline };
    const { range, length, opensInline } = readInlineToken(text, token, scan, lastCommentClose);
    if (range !== undefined) ranges.push(range);
    const next = from + token.index + length;
    scan = {
      ...scan,
      from: next,
      end: next > end ? findLineEnd(text, next) : end,
      hasOpenInline: hasOpenInline || opensInline,
    };
  }
}

function findFencesInHtml(
  text: string,
  from: number,
  position: MarkdownPosition,
): readonly MarkdownRange[] {
  const fences: MarkdownRange[] = [];
  let start = from;
  while (start < text.length) {
    const lineEnd = findLineEnd(text, start);
    const line = expandPrefixTabs(text.slice(start, lineEnd));
    const close = findFenceClose(position, continueContainers(position.containers, line).rest);
    const next =
      close === undefined ? lineEnd : findBlockEnd(text, lineEnd, close, position.containers);
    if (close !== undefined) fences.push({ kind: "fenceInHtml", start, end: next });
    start = next;
  }
  return fences;
}

function mergeFencesOutsideComments(
  fences: readonly MarkdownRange[],
  comments: readonly MarkdownRange[],
): readonly MarkdownRange[] {
  let commentEnd = 0;
  return [...fences, ...comments]
    .sort((left, right) => left.start - right.start)
    .filter(({ kind, start, end }) => {
      if (kind === "comment") commentEnd = end;
      return kind === "comment" || start >= commentEnd;
    });
}

export function findMarkdownRanges(text: string): readonly MarkdownRange[] {
  const ranges: MarkdownRange[] = [];
  const lastCommentClose = text.lastIndexOf(COMMENT_CLOSE);
  let position: MarkdownPosition = { containers: [], inParagraph: false, inEmptyItem: false };
  let hasOpenInline = false;
  let cursor = 0;
  while (cursor < text.length) {
    const lineEnd = findLineEnd(text, cursor);
    const line = readLine(position, expandPrefixTabs(text.slice(cursor, lineEnd)));
    const continuesParagraph = line.position === position;
    ({ position } = line);
    const { containers } = position;
    const fenceClose = findFenceClose(position, line.rest);
    if (fenceClose !== undefined) {
      const end = findBlockEnd(text, lineEnd, fenceClose, containers);
      ranges.push({ kind: "fence", start: cursor, end });
      cursor = end;
      continue;
    }
    const htmlClose = findHtmlClose(position, line.rest);
    const isHtml = htmlClose !== undefined;
    const spansLines = isHtml && !htmlClose.test(line.rest);
    const blockEnd = spansLines ? findBlockEnd(text, lineEnd, htmlClose, containers) : lineEnd;
    const inline = findInlineRanges(
      text,
      {
        from: cursor,
        end: blockEnd,
        isHtml,
        hasOpenInline: continuesParagraph && hasOpenInline,
      },
      lastCommentClose,
    );
    ({ hasOpenInline, end: cursor } = inline);
    const found = spansLines
      ? mergeFencesOutsideComments(
          findFencesInHtml(text.slice(0, blockEnd), lineEnd, position),
          inline.ranges,
        )
      : inline.ranges;
    for (const range of found) ranges.push(range);
  }
  return ranges;
}
