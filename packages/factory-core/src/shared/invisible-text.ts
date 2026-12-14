function isInvisibleCodePoint(codePoint: number): boolean {
  return (
    codePoint === 0x0000 ||
    codePoint === 0x061c ||
    (codePoint >= 0x200b && codePoint <= 0x200f) ||
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    (codePoint >= 0x2060 && codePoint <= 0x2064) ||
    (codePoint >= 0x2066 && codePoint <= 0x2069) ||
    (codePoint >= 0xfe00 && codePoint <= 0xfe0f) ||
    codePoint === 0xfeff ||
    (codePoint >= 0xe0000 && codePoint <= 0xe007f) ||
    (codePoint >= 0xe0100 && codePoint <= 0xe01ef)
  );
}

/** Removes BiDi controls and zero-width, joiner, variation and tag characters (the automation set). */
export function stripInvisibleChars(text: string): string {
  let result = "";
  for (const scalar of text) {
    if (!isInvisibleCodePoint(scalar.codePointAt(0) ?? 0)) {
      result += scalar;
    }
  }
  return result;
}
