const INVISIBLE_UNICODE_RE =
  /[\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF\u{E0000}-\u{E007F}]/gu;

/** Removes BiDi controls and zero-width or tag characters. */
export function stripInvisibleChars(text: string): string {
  return text.replace(INVISIBLE_UNICODE_RE, "");
}
