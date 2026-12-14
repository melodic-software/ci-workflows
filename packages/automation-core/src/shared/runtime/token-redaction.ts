/**
 * Replace token-shaped text before it reaches a log excerpt, an artifact or a comment.
 * factory-core and automation-core must not import each other, so each has a copy of
 * this file. `.github/scripts/token-redaction.test.cjs` fails when the copies differ.
 */
const TOKEN_PATTERNS: readonly (readonly [RegExp, string])[] = [
  [
    /\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,})\b/gu,
    "[REDACTED]",
  ],
  [/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b/gu, "[REDACTED]"],
  [/\bBearer[ \t]+[A-Za-z0-9._~+/=-]{8,}/gu, "Bearer [REDACTED]"],
  [/(\bBearer[^\S\n]+)[A-Za-z0-9._~+/=-]{16,}/giu, "$1[REDACTED]"],
  [/(x-access-token:)[^\s@"'\\]+/giu, "$1[REDACTED]"],
  [/\bAKIA[0-9A-Z]{16}\b/gu, "[REDACTED]"],
  [/\bAIza[0-9A-Za-z_-]{30,}/gu, "[REDACTED]"],
];

export function redactSensitiveTokens(text: string): string {
  let out = String(text ?? "");
  for (const [pattern, replacement] of TOKEN_PATTERNS) {
    out = out.replaceAll(pattern, replacement);
  }
  return out;
}
