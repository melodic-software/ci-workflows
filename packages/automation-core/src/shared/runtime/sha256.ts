import { createHash } from "node:crypto";

const MIN_SHORT_HEX_LENGTH = 4;
const FULL_SHA256_HEX_LENGTH = 64;

/** Compute a lowercase hexadecimal SHA-256 digest of text or binary input. */
export function sha256Hex(input: string | Uint8Array): string {
  const hasher = createHash("sha256");
  hasher.update(input);
  return hasher.digest("hex");
}

/** Compute a bounded prefix of the hexadecimal SHA-256 digest. */
export function sha256ShortHex(input: string | Uint8Array, length = 8): string {
  const clamped = Math.max(
    MIN_SHORT_HEX_LENGTH,
    Math.min(FULL_SHA256_HEX_LENGTH, Math.trunc(length)),
  );
  return sha256Hex(input).slice(0, clamped);
}
