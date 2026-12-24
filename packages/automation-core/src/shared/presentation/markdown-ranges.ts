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
const HTML_TAG = `<(?:[a-z][a-z0-9-]*(?:${HTML_ATTRIBUTE})*${HTML_SPACE}*/?|/[a-z][a-z0-9-]*${HTML_SPACE}*)>`;
const LONE_TAG: LeafBlock = {
  open: new RegExp(`^ {0,3}${HTML_TAG}[ \\t\\f\\r\\n]*$`, "i"),
  close: BLANK_LINE,
};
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

interface Paragraph {
  readonly from: number;
  readonly end: number;
  readonly content: string;
  readonly markup: readonly { readonly pattern: RegExp; readonly lastClose: number }[];
}

interface InlineState {
  readonly paragraph: Paragraph;
  readonly hasOpenTicks: boolean;
  readonly markupEnd: number;
}

interface InlineScan extends InlineState {
  readonly position: MarkdownPosition;
  readonly isHtml: boolean;
  readonly from: number;
  readonly end: number;
}

interface InlineToken {
  readonly range?: MarkdownRange | undefined;
  readonly length: number;
  readonly hasOpenTicks: boolean;
  readonly markupEnd: number;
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

function readParagraph(text: string, from: number, position: MarkdownPosition): Paragraph {
  let end = findLineEnd(text, from);
  let content = text.slice(from, end);
  while (position.inParagraph && end < text.length) {
    const nextEnd = findLineEnd(text, end);
    const line = readLine(position, expandPrefixTabs(text.slice(end, nextEnd)));
    if (line.position !== position) break;
    const width = nextEnd - end;
    content += line.rest.padStart(width).slice(-width);
    end = nextEnd;
  }
  const markup = INLINE_MARKUP.map(({ pattern, close }) => ({
    pattern,
    lastClose: content.lastIndexOf(close),
  }));
  return { from, end, content, markup };
}

function findMarkupEnd(start: number, { from, content, markup }: Paragraph): number {
  const rest = content.slice(start - from);
  for (const { pattern, lastClose } of markup) {
    const found = from + lastClose > start ? pattern.exec(rest) : null;
    if (found !== null) return start + found[0].length;
  }
  return start;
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
  scan: InlineScan,
  lastCommentClose: number,
): InlineToken {
  const { from, paragraph, hasOpenTicks, markupEnd } = scan;
  const start = from + token.index;
  const isInMarkup = start < markupEnd;
  if (token[0] === "<") {
    const readsMarkup = !hasOpenTicks && !isInMarkup;
    return {
      length: 1,
      hasOpenTicks,
      markupEnd: readsMarkup ? findMarkupEnd(start, paragraph) : markupEnd,
    };
  }
  const ticks = token.groups?.ticks;
  if (ticks !== undefined && (hasOpenTicks || isInMarkup)) {
    return { length: ticks.length, hasOpenTicks, markupEnd };
  }
  const found = readInlineRange(text, start, token, lastCommentClose);
  const range = isInMarkup && found !== undefined && found.end > markupEnd ? undefined : found;
  const width = isInMarkup ? 1 : (ticks ?? token[0]).length;
  return {
    range,
    length: range === undefined ? width : range.end - start,
    hasOpenTicks: hasOpenTicks || (ticks !== undefined && range === undefined),
    markupEnd,
  };
}

function findInlineRanges(
  text: string,
  line: InlineScan,
  lastCommentClose: number,
): { ranges: readonly MarkdownRange[]; scan: InlineScan } {
  const ranges: MarkdownRange[] = [];
  const tokens = line.isHtml ? RAW_HTML_TOKEN : INLINE_TOKEN;
  let scan = line;
  while (true) {
    const { from, end, paragraph, position } = scan;
    const token = tokens.exec(text.slice(from, end));
    if (token === null) return { ranges, scan };
    const { range, length, hasOpenTicks, markupEnd } = readInlineToken(
      text,
      token,
      scan,
      lastCommentClose,
    );
    if (range !== undefined) ranges.push(range);
    const next = from + token.index + length;
    scan = {
      ...scan,
      from: next,
      end: next > end ? findLineEnd(text, next) : end,
      paragraph: next > paragraph.end ? readParagraph(text, next, position) : paragraph,
      hasOpenTicks,
      markupEnd,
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
  let paragraph: Paragraph = { from: 0, end: 0, content: "", markup: [] };
  let hasOpenTicks = false;
  let markupEnd = 0;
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
        position,
        isHtml,
        paragraph: cursor < paragraph.end ? paragraph : readParagraph(text, cursor, position),
        hasOpenTicks: continuesParagraph && hasOpenTicks,
        markupEnd,
      },
      lastCommentClose,
    );
    ({ paragraph, hasOpenTicks, markupEnd, end: cursor } = inline.scan);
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
