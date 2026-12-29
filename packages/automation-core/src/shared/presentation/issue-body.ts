import { redactSensitiveTokens } from "../runtime/token-redaction.ts";
import { hasHidingFormula } from "./formulas.ts";
import { parseMarkdownSections } from "./markdown-sections.ts";
import {
  normalizeEmDashes,
  sanitizeInlineText,
  sanitizeMultilineText,
  stripBiDiControlChars,
} from "./sanitizer.ts";

const DEFAULT_COMMENT_CHAR_LIMIT = 12_000;
const REMOVED_COMMENT = "[HTML comment removed]";
const REMOVED_REST = "[unclosed HTML comment and all text after it removed]";
const REMOVED_PART = "[hidden text removed]";
const FORMULA_NOTE = "[formulas below may hide text from readers; nothing was removed]";
const REMOVED_FORMATTING = "[formatting and any hidden text removed]";
const REMOVED_END = "\n[text after this point removed]";

export type IssueFormKind = "bug" | "feature" | "task" | "agent-ready" | "decomposed";

export interface StructuredIssueFormInput {
  readonly kind?: IssueFormKind;
  readonly summary: string;
  readonly context?: string;
  readonly acceptanceCriteria: readonly string[];
  readonly verificationPlan: readonly string[];
  readonly outOfScope?: readonly string[];
  readonly filesLikelyAffected?: readonly string[];
  readonly constraints?: readonly string[];
  readonly parentWorkItemId?: string;
}

function appendBulletSection(
  sections: string[],
  heading: string,
  items: readonly string[] | undefined,
  checklist = false,
): void {
  if (items === undefined || items.length === 0) {
    return;
  }
  const prefix = checklist ? "- [ ] " : "- ";
  const lines = items
    .map((item) => sanitizeInlineText(item))
    .filter((item) => item.length > 0)
    .map((item) => `${prefix}${item}`);
  if (lines.length > 0) {
    sections.push(`## ${heading}\n${lines.join("\n")}`);
  }
}

export function renderStructuredIssueBody(input: StructuredIssueFormInput): string {
  const sections: string[] = [`## Summary\n${sanitizeMultilineText(input.summary).trim()}`];
  const contextParts: string[] = [];
  if (input.parentWorkItemId !== undefined && input.parentWorkItemId.trim().length > 0) {
    contextParts.push(`Parent work item: ${sanitizeInlineText(input.parentWorkItemId)}`);
  }
  if (input.context !== undefined && input.context.trim().length > 0) {
    contextParts.push(sanitizeMultilineText(input.context).trim());
  }
  if (contextParts.length > 0) {
    sections.push(`## Context\n${contextParts.join("\n\n")}`);
  }
  appendBulletSection(sections, "Acceptance Criteria", input.acceptanceCriteria, true);
  appendBulletSection(sections, "Verification Plan", input.verificationPlan, true);
  appendBulletSection(sections, "Out of Scope", input.outOfScope);
  appendBulletSection(sections, "Files Likely Affected", input.filesLikelyAffected);
  appendBulletSection(sections, "Constraints", input.constraints);
  return normalizeEmDashes(sections.join("\n\n"));
}

export function parseIssueBodySections(markdown: string): Readonly<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const [heading, text] of parseMarkdownSections(markdown, 3)) {
    result[heading] = text;
  }
  return result;
}

interface CommentSplit {
  readonly before: string;
  readonly comment?: string;
  readonly isClosed?: boolean;
}

function* splitAtHtmlComments(text: string): Generator<CommentSplit> {
  let position = 0;
  for (;;) {
    const open = text.indexOf("<!--", position);
    if (open < 0) {
      yield { before: text.slice(position) };
      return;
    }
    const before = text.slice(position, open);
    const close = text.indexOf("-->", open + 2);
    if (close < 0) {
      yield { before, comment: text.slice(open), isClosed: false };
      return;
    }
    position = close + 3;
    yield { before, comment: text.slice(open, position), isClosed: true };
  }
}

function replaceHtmlCommentsEvenInCode(raw: string, shown = ""): string {
  const text = stripBiDiControlChars(raw).replaceAll("\r\n", "\n");
  const parts: string[] = [];
  let hasText = false;
  for (const { before, comment, isClosed } of splitAtHtmlComments(text)) {
    parts.push(before);
    if (comment === undefined) break;
    hasText ||= /[^ \n]| {4}/.test(before);
    const isShownByGitHub = isClosed && shown.includes(comment);
    if (isShownByGitHub) {
      hasText = true;
      parts.push(comment);
    } else if (hasText) {
      parts.push(isClosed ? REMOVED_COMMENT : REMOVED_REST);
    }
  }
  return parts.join("");
}

const PLAIN_LANGUAGE =
  "bash|bat|c|cmake|console|cpp|cs|csharp|css|dart|diff|dockerfile|gdscript|go|gradle|graphql|groovy|haskell|hcl|html|http|ini|java|javascript|js|json|jsonc|jsonl|jsx|kotlin|log|lua|markdown|math|md|mjs|nix|patch|perl|php|plaintext|powershell|ps1|pwsh|py|python|rb|rs|ruby|rust|scala|scss|sh|shell|sql|svelte|swift|terraform|text|toml|ts|tsx|txt|typescript|vue|xml|yaml|yml|zig|zsh";
const UPLOAD = String.raw`https:\/\/(?:github\.com\/user-attachments\/assets\/|user-images\.githubusercontent\.com\/\d{1,12}\/\d{1,12}-)[0-9a-f-]{36}(?:\.[a-z]{3,4})?`;
const PLAIN_ALT = String.raw`(?:image|screenshot(?:[\s\d_:.-]|at|[ap]m){0,40})?`;
const PLAIN_TAG =
  "a|b|blockquote|br|code|dd|del|details|div|dl|dt|em|h[1-6]|hr|i|ins|kbd|li|ol|p|pre|s|samp|strong|summary|table|tbody|td|tfoot|th|thead|tr|ul";
const LABELED_LINK_ADDRESS = String.raw`(?<=[\p{L}\p{N}][^\p{L}\p{N}\[\]]{0,9}\])\([^\s()]{1,2000}(?:\([^\s()]{0,200}\)[^\s()]{0,200})?\)`;
const LABELED_LINK_TAG = String.raw`<a[ \t]{1,4}href="https?:[^"\s<>]{1,2000}"[ \t]{0,4}>(?=[^\p{L}\p{N}<>]{0,9}[\p{L}\p{N}])`;
const PLAIN_MARKUP = new RegExp(
  [
    String.raw`^[ \t>]{0,40}(?:(?:[*+-]|\d{1,9}[.)])[ \t]{1,4}(?:\[[ x]\][ \t])?)?(?:${"`"}{3,}|~{3,})[ \t]{0,4}(?:${PLAIN_LANGUAGE})?[ \t]{0,9}$`,
    String.raw`^[ \t>]{0,40}(?:(?:[*+-]|\d{1,9}[.)])(?:[ \t]{1,4}|$)){1,3}(?:\[[ x]\][ \t])?`,
    String.raw`!\[(?:${PLAIN_ALT}|\[hidden text removed\])\]\(${UPLOAD}\)`,
    String.raw`<img(?:[ \t]{1,4}(?:(?:width|height)="\d{1,5}"|alt="${PLAIN_ALT}"|src="${UPLOAD}")){1,6}[ \t]{0,4}\/?>`,
    String.raw`<\/?(?:${PLAIN_TAG})(?:[ \t]{1,4}(?:open|align="(?:left|center|right)"))?[ \t]{0,4}\/?>`,
    LABELED_LINK_ADDRESS,
    LABELED_LINK_TAG,
    "&(?:amp|apos|gt|lt|nbsp|quot|#39);",
    ...[REMOVED_COMMENT, REMOVED_REST, REMOVED_PART].map((note) =>
      note.replace(/[[\]]/g, String.raw`\$&`),
    ),
  ].join("|"),
  "gimu",
);
const HIDING_MARKUP =
  /(?<=^[ \t>]{0,40})(`{3,}|~{3,})[^`\n]{1,200}$|(\]\([^\s()]{1,2000})[ \t]{1,9}(?:"[^"\n]{0,500}"|'[^'\n]{0,500}')\)|!\[[^[\]]{0,2000}\]\([^()]{0,2000}\)|<[^<>]{1,2000}>/gmu;
const UPLOADS = new RegExp(UPLOAD, "iu");
const REFERENCE = new RegExp(
  [
    `(?<address>${LABELED_LINK_ADDRESS}|${LABELED_LINK_TAG}|${UPLOAD})`,
    String.raw`(?:https:\/\/github\.com\/(?<urlRepo>[\w.-]{1,40}\/[\w.-]{1,100})\/(?:issues|pull|discussions)\/(?<urlNumber>\d{1,9})(?:#(?<part>issuecomment-|discussion_r|pullrequestreview-)(?<partNumber>\d{1,12}))?)`,
    String.raw`(?:https:\/\/github\.com\/(?<commitRepo>[\w.-]{1,40}\/[\w.-]{1,100})\/commit\/(?<commit>[0-9a-f]{7})[0-9a-f]{0,33}\b)`,
    String.raw`(?:(?:\b(?<numberRepo>[\w.-]{1,40}\/[\w.-]{1,100}))?#(?<number>\d{1,9}))`,
    String.raw`(?:(?:\b(?<idRepo>[\w.-]{1,40}(?:\/[\w.-]{1,100})?)@)?(?<!\.)\b(?<id>[0-9a-f]{7})[0-9a-f]{0,33}\b)`,
  ].join("|"),
  "giu",
);
const EMOJI = /\p{Regional_Indicator}+|[\p{Extended_Pictographic}\p{Emoji_Modifier}]/gu;
const EMOJI_OR_NAME = new RegExp(`${EMOJI.source}|:[+_-]?[a-z0-9][a-z0-9_+-]{0,40}:`, "giu");
const SOME_EMOJI = "[emoji]";
const COMMON_EMOJI =
  /:(?:\+1|-1|x|question|tada|warning|(?:heavy|white)_check_mark|(?:green|red|yellow)_circle):/giu;
const flagLettersOf = (text: string): string =>
  (text.match(/\p{Regional_Indicator}/gu) ?? []).join("");
const UNNAMED_DETAILS = /<details(?:[ \t]{1,4}open)?[ \t]{0,4}>(?!\s{0,99}<summary)/giu;
const CODE = /(```[\s\S]*?```|`[^`\n]*`)/u;

type FoundReference = Readonly<Record<string, string | undefined>>;

function describeReferencedPart({ part, partNumber }: FoundReference): string {
  if (part === undefined) return "";
  return ` (${part.startsWith("pull") ? "review" : "comment"} ${partNumber})`;
}

function shortenReference(
  reference: string,
  found: FoundReference,
  references: ReadonlySet<string>,
  isCode: boolean,
): string {
  if (found.address !== undefined) return reference;
  const number = found.urlNumber ?? found.number;
  const short = number === undefined ? `@${found.commit ?? found.id}` : `#${number}`;
  const repo = found.urlRepo ?? found.commitRepo ?? found.numberRepo ?? found.idRepo;
  const plain = short.replace("@", "");
  const shortForms = [`${repo}${short}`, `${repo?.split("/")[0]}${short}`, plain];
  const form = shortForms.find((one) => references.has(one));
  const isKept = references.has(reference) && (isCode || form === undefined);
  return isKept ? reference : `${form ?? plain}${describeReferencedPart(found)}`;
}

function shortenUnshown(text: string, shown: string, isShortInText: boolean): string {
  const references = new Set(shown.match(REFERENCE));
  const emoji = new Set(shown.match(EMOJI_OR_NAME));
  const areFlagsShown = flagLettersOf(text) === flagLettersOf(shown);
  const shorten = (part: string, isCode: boolean): string =>
    part.replace(REFERENCE, (reference, ...rest) =>
      shortenReference(reference, rest.at(-1) as FoundReference, references, isCode),
    );
  const parts = isShortInText ? text.split(CODE) : [text];
  return parts
    .map((part, index) => shorten(part, !isShortInText || index % 2 === 1))
    .join("")
    .replace(EMOJI_OR_NAME, (one) => {
      const isKept =
        (emoji.has(one) && (areFlagsShown || flagLettersOf(one) === "")) ||
        one.replace(COMMON_EMOJI, "") === "";
      return isKept ? one : SOME_EMOJI;
    });
}

const lettersOf = (text: string): string =>
  text
    .replaceAll(SOME_EMOJI, " ")
    .replace(COMMON_EMOJI, " ")
    .replace(/\((comment|review) \d{1,12}\)/gu, " $1 ")
    .replace(EMOJI, " ")
    .toLowerCase()
    .replace(/[\s\p{P}$+<=>^`|~]+/gu, "");

function shownLettersOf(text: string, shown: string, shownLines: ReadonlySet<string>): string {
  const keepShown = (markup: string, ...rest: readonly unknown[]): string => {
    if (/^[<&(]/.test(markup)) return shown.includes(markup) ? markup : " ";
    const [offset, whole] = rest.slice(-2) as [number, string];
    const end = whole.indexOf("\n", offset);
    const line = whole.slice(offset, end < 0 ? undefined : end);
    return /^[ \t>]*[\d*+`~-]/.test(markup) && shownLines.has(line.replace(/^[ \t>]+/, "").trim())
      ? markup
      : " ";
  };
  return lettersOf(
    text
      .replace(UNNAMED_DETAILS, (tag) => (shown.includes(tag) ? tag : " Details "))
      .replace(PLAIN_MARKUP, keepShown),
  );
}

export function replaceUnshownText(body: string, shown: string): string {
  const visible = stripBiDiControlChars(shown).replaceAll("\r\n", "\n");
  const lines = new Set(visible.split("\n").map((line) => line.trim()));
  const letters = lettersOf(visible);
  const text = replaceHtmlCommentsEvenInCode(body, visible);
  const note = [shown.replaceAll("\r\n", "\n"), visible]
    .flatMap((form) => [form, form.replaceAll("\\$", "\\#")])
    .some(hasHidingFormula)
    ? `${FORMULA_NOTE}\n`
    : "";
  const putNotes = (raw: string, isKept = (_: string) => false): string =>
    raw.replace(HIDING_MARKUP, (part, fence, link) => {
      if (isKept(part) || part.replace(PLAIN_MARKUP, "") === "") return part;
      if (fence !== undefined) return `${fence}${REMOVED_PART}`;
      if (link !== undefined) return `${link}) ${REMOVED_PART}`;
      const [upload] = UPLOADS.exec(part) ?? [];
      return upload === undefined ? REMOVED_PART : `![${REMOVED_PART}](${upload})`;
    });
  const attempts = [
    (raw: string) => raw,
    (raw: string) => putNotes(raw, (part) => visible.includes(part)),
    (raw: string) =>
      raw
        .split(CODE)
        .map((part, index) =>
          index % 2 === 1
            ? part.replace(/^```.*/u, (opening) => putNotes(opening))
            : putNotes(part),
        )
        .join(""),
  ];
  for (const isShortInText of [false, true]) {
    const shortened = shortenUnshown(text, visible, isShortInText);
    for (const attempt of attempts) {
      const candidate = attempt(shortened);
      if (shownLettersOf(candidate, visible, lines) === letters) {
        return `${note}${candidate}`;
      }
    }
  }
  return `${note}${REMOVED_FORMATTING}\n${visible}`.trimEnd();
}

export function sanitizeBoundedWorkItemComment(
  body: string,
  maxChars = DEFAULT_COMMENT_CHAR_LIMIT,
): string {
  const visible = normalizeEmDashes(replaceHtmlCommentsEvenInCode(body));
  const text = redactSensitiveTokens(visible).trim();
  if (text.length <= maxChars) return text;
  const cut = text.slice(0, Math.max(0, maxChars - REMOVED_END.length));
  return `${cut.replace(/[\uD800-\uDBFF]$/, "")}${REMOVED_END}`.slice(0, maxChars);
}
