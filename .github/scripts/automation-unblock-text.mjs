import { stripBiDiControlChars } from "../../packages/automation-core/src/shared/presentation/sanitizer.ts";
import { redactSensitiveTokens } from "../../packages/automation-core/src/shared/runtime/token-redaction.ts";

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
