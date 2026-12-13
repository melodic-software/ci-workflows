const encoder = new TextEncoder();

export const BYTES_PER_KB = 1024;
export const BYTES_PER_MIB = BYTES_PER_KB * BYTES_PER_KB;

/** Convert kibibytes to bytes, clamping negative or non-finite inputs to zero. */
export function kbToBytes(kilobytes: number): number {
  if (!Number.isFinite(kilobytes) || kilobytes <= 0) {
    return 0;
  }
  return Math.trunc(kilobytes * BYTES_PER_KB);
}

/** Measure exact UTF-8 encoded byte length of a string. */
export function utf8ByteLength(text: string): number {
  return encoder.encode(text).byteLength;
}

function fitTextPrefixToBytes(text: string, budgetBytes: number): string {
  if (budgetBytes <= 0 || text.length === 0) {
    return "";
  }
  let usedBytes = 0;
  let endIndex = 0;
  for (const scalar of text) {
    const scalarBytes = utf8ByteLength(scalar);
    if (usedBytes + scalarBytes > budgetBytes) {
      break;
    }
    usedBytes += scalarBytes;
    endIndex += scalar.length;
  }
  return text.slice(0, endIndex);
}

/**
 * Truncate text so its UTF-8 byte length stays within maxBytes without
 * splitting Unicode scalar values or UTF-16 surrogate pairs.
 */
export function truncateUtf8ToBytes(
  text: string,
  maxBytes: number,
  suffix = "...",
): string {
  const limit = Number.isFinite(maxBytes)
    ? Math.max(0, Math.trunc(maxBytes))
    : 0;
  if (limit === 0) {
    return "";
  }
  if (utf8ByteLength(text) <= limit) {
    return text;
  }
  const suffixBytes = utf8ByteLength(suffix);
  if (suffixBytes > limit) {
    return fitTextPrefixToBytes(suffix, limit);
  }
  const prefixBudget = limit - suffixBytes;
  return `${fitTextPrefixToBytes(text, prefixBudget)}${suffix}`;
}
