/**
 * Replace token-shaped text before it reaches a log excerpt, an artifact or a comment.
 * factory-core and automation-core must not import each other, so each has a copy of
 * this file. `.github/scripts/token-redaction.test.cjs` fails when the copies differ.
 */

/** A word boundary, or the end of a JSON escape such as `\n` inside serialized text. */
const START = String.raw`(?:(?<=\\(?:[nrtbf]|u[0-9A-Fa-f]{4}))|\b)`;

/** Like START, but never inside a run of base64url characters, so a long run is scanned once. */
const RUN_START = String.raw`(?:(?<=\\(?:[nrtbf]|u[0-9A-Fa-f]{4}))|(?<![A-Za-z0-9_-]))`;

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
    /(x-access-token:(?:\s|\\{1,4}(?:[bfnrt]|u00[01][0-9A-Fa-f]))*(?:(?:(?:\\{0,7}["']|\\{1,7}u00(?:22|27))(?:[^\S\r\n]|\\{1,4}(?:[bfnrt]|u00[01][0-9A-Fa-f]))*)+@?(?=[^\s@"'\\,:{}[\]]))?)(?!x-access-token:)[^\s@"'\\{[](?:(?!x-access-token:)[^\s@"'\\])*/giu,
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
    new RegExp(String.raw`${START}ya29\.[A-Za-z0-9._-]{16,}`, "gu"),
    "[REDACTED]",
  ],
  [new RegExp(`${START}xox[abeoprs]-[A-Za-z0-9-]{10,}`, "gu"), "[REDACTED]"],
  [
    /((?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]{0,31}:(?:\\?\/){2}[^\s/?#:@"'\\<>{}[\]^|`]*:)(?!\d{1,5}[?#])[^\s/"\\]+(?=@(?!sha\d+:))/gu,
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
