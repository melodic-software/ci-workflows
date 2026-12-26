import { stripBiDiControlChars } from "#automation-core/presentation";
import { redactSensitiveTokens } from "#automation-core/runtime";

export function flattenAndRedact(value) {
  return redactSensitiveTokens(
    stripBiDiControlChars(String(value || "")).replace(/[\r\n]+/gu, " "),
  );
}

export function sanitizeFallback(value, maxLen) {
  return flattenAndRedact(value)
    .replace(/`/gu, "'")
    .replace(/@/gu, "@\u200B")
    .replace(/</gu, "&lt;")
    .trim()
    .slice(0, maxLen);
}
