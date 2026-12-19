/**
 * Replace token-shaped text before it reaches a log excerpt, an artifact or a comment.
 */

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

const TOKEN_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [
    new RegExp(
      String.raw`${START}(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,})\b`,
      "gu",
    ),
    "[REDACTED]",
  ],
  [
    new RegExp(
      String.raw`${START}sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b`,
      "gu",
    ),
    "[REDACTED]",
  ],
  [
    new RegExp(
      String.raw`${START}Bearer(?:[ \t]|\\t)+[A-Za-z0-9._~+/=-]{8,}`,
      "gu",
    ),
    "Bearer [REDACTED]",
  ],
  [
    new RegExp(
      String.raw`(${START}Bearer(?:[^\S\n]|\\[tr])+)[A-Za-z0-9._~+/=-]{16,}`,
      "giu",
    ),
    "$1[REDACTED]",
  ],
  [
    new RegExp(
      String.raw`(${X_ACCESS_TOKEN_PREFIX}(?:(?:(?:\\{0,7}["']|\\{1,7}u00(?:22|27))(?:[^\S\r\n]|\\{1,4}(?:[bfnrt]|u00[01][0-9A-Fa-f]))*)+@?(?=[^\s@"'\\,:{}[\]]))?)(?!x-access-token:)[^\s@"'\\{[](?:(?!x-access-token:)[^\s@"'\\])*`,
      "giu",
    ),
    "$1[REDACTED]",
  ],
  [new RegExp(String.raw`${START}AKIA[0-9A-Z]{16}\b`, "gu"), "[REDACTED]"],
  [new RegExp(`${START}AIza[0-9A-Za-z_-]{30,}`, "gu"), "[REDACTED]"],
  [
    new RegExp(
      String.raw`${RUN_START}eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*\.[A-Za-z0-9_.-]*`,
      "gu",
    ),
    "[REDACTED]",
  ],
  [
    new RegExp(
      String.raw`${RUN_START}(?=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*\.)([A-Za-z0-9_-]*?[_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*\.[A-Za-z0-9_.-]*`,
      "gu",
    ),
    "$1[REDACTED]",
  ],
  [
    new RegExp(String.raw`${START}ya29\.[A-Za-z0-9._-]{16,}`, "gu"),
    "[REDACTED]",
  ],
  [
    new RegExp(`${START}x(?:ox[abeoprs]|app)-[A-Za-z0-9-]{10,}`, "gu"),
    "[REDACTED]",
  ],
  [
    new RegExp(
      String.raw`(hooks\.slack(?:-gov)?\.com${SLASH}(?:services|triggers|workflows)${SLASH})(?:[A-Za-z0-9_-]|${SLASH}){8,}`,
      "gu",
    ),
    "$1[REDACTED]",
  ],
  [
    new RegExp(String.raw`${START}(?<!\/)1${SLASH}{2}[A-Za-z0-9_-]{20,}`, "gu"),
    "[REDACTED]",
  ],
  [
    new RegExp(
      String.raw`((?:[A-Za-z0-9+.-]|\[REDACTED\]):${SLASH}{2}(?!${HOST_PORT})(?:\[REDACTED\]|[^\s/?#:@"'\\<>{}[\]^|\x60])*:)(?:[^\s/"\\]+${AT_HOST}|(?:(?!:${SLASH}{2})(?:[^\s/"\\]|${SLASH}))+${AT_HOST})`,
      "gu",
    ),
    "$1[REDACTED]",
  ],
];

export function redactSensitiveTokens(text: string): string {
  let out = String(text ?? "");
  for (const [pattern, replacement] of TOKEN_PATTERNS) {
    out = out.replaceAll(pattern, replacement);
  }
  return out;
}
