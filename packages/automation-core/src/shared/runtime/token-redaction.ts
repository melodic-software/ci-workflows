/**
 * Replace token-shaped text before it reaches a log excerpt, an artifact or a comment.
 */

import { type TextView, viewsOfDecodedText, viewWithoutInvisibleChars } from "./text-view.ts";

/** A word boundary, or the end of a JSON escape such as `\n` inside serialized text. */
const START = String.raw`(?:(?<=\\(?:[nrtbf]|u[0-9A-Fa-f]{4}))|\b)`;

/** Like START, but never inside a run of base64url characters, so a long run is scanned once. */
const RUN_START = String.raw`(?:(?<=\\(?:[nrtbf]|u[0-9A-Fa-f]{4}))|(?<![A-Za-z0-9_-]))`;

/** `x-access-token:` and the whitespace or JSON escapes that may follow it. */
export const X_ACCESS_TOKEN_PREFIX = String.raw`x-access-token:(?:\s|\\{1,4}(?:[bfnrt]|u00[01][0-9A-Fa-f]))*`;

/** A slash, plain or escaped as in serialized JSON. */
const SLASH = String.raw`(?:\\{0,4}\/)`;

/**
 * `host:port` before a path, query or fragment, as opposed to `user:password`. Only
 * `localhost` and dotted names count as hosts, so `name:80/a@b` loses its port and path.
 */
const HOST_PORT = String.raw`(?:localhost|[^\s/?#:@"'\\.]*\.[^\s/?#:@"'\\]*):\d{1,5}(?:${SLASH}|#|\?[^\s/=@"\\]*=)`;

/** The `@` before a host. A digest such as `@sha256:0123ab` is not one; a port has at most 5 digits. */
const AT_HOST = String.raw`(?=@(?!sha\d+:[0-9A-Fa-f]{6}))`;

const MASK = "\uFFFF";
const MASKED_RUN = new RegExp(`${MASK}+`, "gu");

const X_ACCESS_TOKEN = String.raw`(${X_ACCESS_TOKEN_PREFIX}(?:(?:(?:\\{0,7}["']|\\{1,7}u00(?:22|27))(?:[^\S\r\n]|\\{1,4}(?:[bfnrt]|u00[01][0-9A-Fa-f]))*)+@?(?=[^\s@"'\\,:{}[\]]))?)(?!x-access-token:)`;

const BEARER_CHAR = `(?:[A-Za-z0-9._~+=%-]|${SLASH})`;

const ORDERED_RULES: readonly RegExp[] = [
  new RegExp(
    String.raw`${START}(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,})\b`,
    "gu",
  ),
  new RegExp(String.raw`${START}sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b`, "gu"),
  new RegExp(String.raw`(${START}Bearer(?:[ \t]|\\t)+)[A-Za-z0-9._~+/=-]{8,}`, "gu"),
  new RegExp(String.raw`(${START}Bearer(?:[^\S\n]|\\[tr])+)[A-Za-z0-9._~+/=-]{16,}`, "giu"),
  new RegExp(
    String.raw`${X_ACCESS_TOKEN}[^\s@"'\\{[${MASK}](?:(?!x-access-token:)[^\s@"'\\])*`,
    "giu",
  ),
  new RegExp(String.raw`${START}AKIA[0-9A-Z]{16}\b`, "gu"),
  new RegExp(`${START}AIza[0-9A-Za-z_-]{30,}`, "gu"),
  new RegExp(String.raw`${RUN_START}eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*\.[A-Za-z0-9_.-]*`, "gu"),
  new RegExp(
    String.raw`${RUN_START}(?=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*\.)([A-Za-z0-9_-]*?[_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*\.[A-Za-z0-9_.-]*`,
    "gu",
  ),
  new RegExp(String.raw`${START}ya29\.[A-Za-z0-9._-]{16,}`, "gu"),
  new RegExp(`${START}x(?:ox[abeoprs]|app)-[A-Za-z0-9-]{10,}`, "gu"),
  new RegExp(
    String.raw`(hooks\.slack(?:-gov)?\.com${SLASH}(?:services|triggers|workflows)${SLASH})(?:[A-Za-z0-9_-]|${SLASH}){8,}`,
    "gu",
  ),
  new RegExp(String.raw`${START}(?<!\/)1${SLASH}{2}[A-Za-z0-9_-]{20,}`, "gu"),
  new RegExp(
    String.raw`((?:[A-Za-z0-9+.${MASK}-]|\[REDACTED\]):${SLASH}{2}(?!${HOST_PORT})(?:\[REDACTED\]|[^\s/?#:@"'\\<>{}[\]^|\x60])*:)(?:[^\s/"\\]+${AT_HOST}|(?:(?!:${SLASH}{2})(?:[^\s/"\\]|${SLASH}))+${AT_HOST})`,
    "gu",
  ),
];

const TOKEN_RULES: readonly RegExp[] = [
  ...ORDERED_RULES,
  new RegExp(
    String.raw`${X_ACCESS_TOKEN}[^\s@"'\\{[](?:(?!x-access-token:)(?:[^\s@"'\\]|${SLASH}))*`,
    "giu",
  ),
  new RegExp(
    String.raw`(?=${BEARER_CHAR})(?<=(?<before>${START}Bearer(?:[\p{Z}\t\uFEFF]|\\t)+))${BEARER_CHAR}{8,}`,
    "gu",
  ),
  new RegExp(
    String.raw`(?=${BEARER_CHAR})(?<=(?<before>${START}Bearer(?:[^\S\n]|\\[tr])+))${BEARER_CHAR}{16,}`,
    "giu",
  ),
  new RegExp(`${START}ghs_[A-Za-z0-9._-]{36,}`, "gu"),
  new RegExp(`${START}x(?:ox[abceoprs]|app|wfp)-[A-Za-z0-9_-]{10,}`, "gu"),
  new RegExp(`xoxd-(?:[A-Za-z0-9%+=_-]|${SLASH}){10,}`, "gu"),
  new RegExp(
    String.raw`(?<=(?<before>hooks\.slack(?:-gov)?\.com${SLASH}(?:services|triggers|workflows)${SLASH}))(?:[A-Za-z0-9_+-]|${SLASH}){8,}`,
    "gu",
  ),
];

const SHORT_TOKEN = new RegExp(
  String.raw`${START}(?:sk-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{20,})\b`,
  "gu",
);

const JOINED_RULES: readonly RegExp[] = [
  SHORT_TOKEN,
  new RegExp(String.raw`(?<=(?<before>(?<!\/)1${SLASH}{2}))[A-Za-z0-9_-]{20,}`, "gu"),
  new RegExp(
    String.raw`(?=${BEARER_CHAR})(?<=(?<before>Bearer(?:[\s\p{Cc}\p{Cf}]|\\[bfnrt])+))${BEARER_CHAR}{8,}`,
    "giu",
  ),
];

const LABEL = /x-access-token:?|Bearer|ya29(?=\.)/giu;

function maskInOrder(source: string): string {
  let masked = source;
  for (const rule of ORDERED_RULES) {
    masked = masked.replaceAll(rule, (match: string, prefix: unknown) => {
      const kept = typeof prefix === "string" ? prefix : "";
      return kept + MASK.repeat(match.length - kept.length);
    });
  }
  return masked;
}

function* findValues(view: TextView, rule: RegExp) {
  for (const { 0: match, 1: prefix = "", index, groups } of view.text.matchAll(rule)) {
    const end = index + match.length;
    const before = groups?.before;
    yield before === undefined
      ? { view, from: index, start: index + prefix.length, end }
      : { view, from: index - before.length, start: index, end };
  }
}

function findAll(views: readonly TextView[], rules: readonly RegExp[]) {
  const distinct = [...new Map(views.map((view) => [view.text, view])).values()];
  return rules.flatMap((rule) => distinct.flatMap((view) => [...findValues(view, rule)]));
}

function replaceHidden(source: string, hidden: Uint8Array): string {
  let output = "";
  let end = 0;
  for (let start = hidden.indexOf(1); start >= 0; start = hidden.indexOf(1, end)) {
    output += `${source.slice(end, start)}[REDACTED]`;
    end = hidden.indexOf(0, start);
    if (end < 0) return output;
  }
  return output + source.slice(end);
}

function hideJoined(hidden: Uint8Array, matches: ReturnType<typeof findAll>): void {
  for (const { view, from, start, end } of matches) {
    const last = (view.ends[end - 1] ?? 0) + 1;
    const isJoined = hidden.subarray(view.starts[from], last).includes(1);
    const isReadable = hidden.subarray(view.starts[start], last).includes(0);
    if (!(isJoined && isReadable)) continue;
    for (let at = start; at < end; at += 1) {
      if (view.text.charAt(at) >= " ") {
        hidden.fill(1, view.starts[at], (view.ends[at] ?? 0) + 1);
      }
    }
  }
}

function showLastLabels(hidden: Uint8Array, view: TextView): void {
  for (const { 0: label, index } of view.text.matchAll(LABEL)) {
    const start = view.starts[index] ?? 0;
    const next = view.starts[index + label.length] ?? hidden.length;
    if (hidden[start] === 1 && hidden[next] !== 1) hidden.fill(0, start, next);
  }
}

function redact(text: string, rules: readonly RegExp[]): string {
  const source = String(text ?? "");
  const hidden = new Uint8Array(source.length);
  const places = new Uint32Array(source.length).map((_, index) => index);
  const plain = { text: source, starts: places, ends: places };
  const visible = viewWithoutInvisibleChars(plain);

  const hideAll = (view: TextView) => {
    const masked = { ...view, text: maskInOrder(view.text) };
    for (const { start, end } of [...findAll([masked], [MASKED_RUN]), ...findAll([view], rules)]) {
      hidden.fill(1, view.starts[start], (view.ends[end - 1] ?? 0) + 1);
    }
  };

  hideAll(plain);
  const marks = hidden.slice();
  const withMarks = (view: TextView): TextView => ({
    ...view,
    text: Array.from(view.starts, (place, at) =>
      marks[place] === 1 ? MASK : view.text.charAt(at),
    ).join(""),
  });
  if (visible.text !== source) hideAll(visible);
  if (!hidden.includes(1)) return source;

  const [decoded, bare, uncommented] = viewsOfDecodedText(visible);
  const views = [decoded, bare, uncommented];
  const joinable = [
    ...findAll([...views.map(withMarks), ...views], TOKEN_RULES),
    ...findAll([plain, visible, ...views], JOINED_RULES),
  ];
  hideJoined(hidden, [...joinable, ...joinable]);
  showLastLabels(hidden, bare);
  return replaceHidden(source, hidden);
}

/**
 * Every rule reads the text as given and without its invisible characters, and overlapping
 * matches become one `[REDACTED]`. The ordered rules also run one after the other, because
 * a URL can hold a hidden token. Text with decoded JSON escapes only extends a match that
 * it overlaps. A label at the end of a match stays readable, because its value
 * can follow on the next line.
 */
export function redactSensitiveTokens(text: string): string {
  return redact(text, TOKEN_RULES);
}

/** Also redacts `sk-` and `AIza` values below the length limits of `redactSensitiveTokens`. */
export function redactShortAndSensitiveTokens(text: string): string {
  return redact(text, [...TOKEN_RULES, SHORT_TOKEN]);
}
