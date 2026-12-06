/**
 * Pure UTF-8 byte-length and surrogate-safe truncation helpers.
 * Zero Node builtins, zero I/O.
 */

const TEXT_ENCODER = new TextEncoder();

/** Compute exact UTF-8 byte length without Node `Buffer`. */
export function utf8ByteLength(text: string): number {
  return TEXT_ENCODER.encode(text).byteLength;
}

/** Truncate a single UTF-8 string to fit within `maxBytes` without splitting surrogate pairs. */
export function truncateUtf8ToBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (utf8ByteLength(text) <= maxBytes) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (utf8ByteLength(text.slice(0, mid)) <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  let end = low;
  if (end > 0 && end < text.length) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return text.slice(0, end);
}
